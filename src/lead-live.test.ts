import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as grpc from "@grpc/grpc-js";
import * as WebSocket from "ws";
import { LeadsCache } from "./leads-cache";
import {
  createLeadStream,
  LeadChange,
  loadPubSub,
  parseSchema,
} from "./services/leadStream.service";
import { createLeadWatch } from "./services/leadWatch.service";

const until = async (check: () => boolean) => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("timed out");
};

const SCHEMA = JSON.stringify({
  type: "record",
  name: "LeadChangeEvent",
  fields: [
    {
      name: "ChangeEventHeader",
      type: {
        type: "record",
        name: "ChangeEventHeader",
        fields: [
          { name: "changeType", type: "string" },
          { name: "commitNumber", type: "long" },
        ],
      },
    },
  ],
});
/** commitNumber is too big for a plain JS number, like real ones can be. */
const encode = (changeType: string) =>
  parseSchema(SCHEMA).toBuffer({
    ChangeEventHeader: { changeType, commitNumber: 2n ** 60n },
  });

type Stream = grpc.ServerDuplexStream<{ num_requested: number }, object>;

/** A small Pub/Sub server that speaks the real protocol. */
const startServer = async (validToken: string) => {
  const streams: Stream[] = [];
  const requested: number[] = [];
  const refuse = {
    code: grpc.status.UNAUTHENTICATED,
    details: "bad token",
  };
  const server = new grpc.Server();
  server.addService(loadPubSub().service, {
    GetTopic: (
      call: grpc.ServerUnaryCall<unknown, unknown>,
      done: grpc.sendUnaryData<object>,
    ) =>
      call.metadata.get("accesstoken")[0] === validToken &&
      call.metadata.get("tenantid")[0] === "00Dtest"
        ? done(null, { can_subscribe: true })
        : done(refuse),
    GetSchema: (_call: unknown, done: grpc.sendUnaryData<object>) =>
      done(null, { schema_json: SCHEMA }),
    Subscribe: (stream: Stream) => {
      streams.push(stream);
      stream.on("data", (r) => requested.push(r.num_requested));
      stream.on("error", () => {});
    },
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (err, p) => (err ? reject(err) : resolve(p)),
    ),
  );
  const push = (payloads: Buffer[], pending = 90) =>
    streams[streams.length - 1].write({
      events: payloads.map((payload) => ({
        event: { schema_id: "s", payload },
      })),
      pending_num_requested: pending,
    });

  return {
    port,
    streams,
    requested,
    push,
    close: () => server.forceShutdown(),
  };
};

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

const setup = async (tokens = ["good"]) => {
  const server = await startServer("good");
  const changes: LeadChange[] = [];
  const live: boolean[] = [];
  const dropped: string[] = [];
  const stream = createLeadStream({
    endpoint: `127.0.0.1:${server.port}`,
    credentials: grpc.credentials.createInsecure(),
    getSession: async () => ({
      ok: true,
      value: {
        accessToken: tokens[0],
        instanceUrl: "https://example.test",
        orgId: "00Dtest",
      },
    }),
    dropSession: (used) => {
      dropped.push(used.accessToken);
      tokens.shift();
    },
    onChange: (c) => changes.push(c),
    onLive: (l) => live.push(l),
    minRetryMs: 10,
    maxRetryMs: 20,
  });
  cleanups.push(server.close, stream.stop);
  stream.start();
  await until(() => server.requested.length > 0);

  return { server, changes, live, dropped };
};

describe("lead stream", () => {
  it("turns change events into change kinds", async () => {
    const { server, changes, live } = await setup();
    assert.deepEqual(live, [true]);

    server.push([encode("CREATE")]);
    await until(() => changes.length === 1);
    server.push([encode("DELETE"), encode("GAP_UPDATE")]);
    await until(() => changes.length === 3);

    assert.deepEqual(changes, ["created", "deleted", "changed"]);
  });

  it("still reports a change it can't decode", async () => {
    const { server, changes } = await setup();
    server.push([Buffer.from([0xff])]);
    await until(() => changes.length === 1);
    assert.deepEqual(changes, ["changed"]);
  });

  it("asks for more events before running out", async () => {
    const { server } = await setup();
    assert.deepEqual(server.requested, [100]);

    server.push([], 10);
    await until(() => server.requested.length === 2);
    assert.equal(server.requested[1], 90);
  });

  it("logs in again when the token has expired", async () => {
    const { live, dropped } = await setup(["expired", "good"]);
    assert.deepEqual(dropped, ["expired"]);
    assert.deepEqual(live, [true]);
  });

  it("reconnects after the connection drops", async () => {
    const { server, live, changes } = await setup();
    server.streams[0].end();
    await until(() => server.streams.length === 2);
    await until(() => live.length === 3);
    assert.deepEqual(live, [true, false, true]);

    server.push([encode("UPDATE")]);
    await until(() => changes.length === 1);
    assert.deepEqual(changes, ["updated"]);
  });
});

/** Just enough of a WebSocket to record what is sent. */
const fakeSocket = () => {
  const sent: { type: string; live?: boolean; changes?: string[] }[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: (text: string) => sent.push(JSON.parse(text)),
  });
  return { ws: ws as unknown as WebSocket, sent };
};

describe("lead watch", () => {
  it("tells watchers the state, then merges a burst into one message", async () => {
    const watch = createLeadWatch();
    const { ws, sent } = fakeSocket();
    watch.add(ws);
    watch.onLive(true);
    watch.onChange("created");
    watch.onChange("updated");
    watch.onChange("created");

    await until(() => sent.length === 3);
    assert.deepEqual(sent, [
      { type: "leads-live", live: false },
      { type: "leads-live", live: true },
      { type: "leads-changed", changes: ["created", "updated"] },
    ]);
  });

  it("stops sending after a socket is removed", () => {
    const watch = createLeadWatch();
    const { ws, sent } = fakeSocket();
    watch.add(ws);
    watch.remove(ws);
    watch.onLive(true);
    assert.equal(sent.length, 1);
  });
});

describe("leads cache", () => {
  it("does not keep a list that was read before a change", async () => {
    let finish!: (names: string[]) => void;
    const slow = LeadsCache.load("list", async () => ({
      ok: true as const,
      value: await new Promise<string[]>((r) => (finish = r)),
    }));

    LeadsCache.invalidate(); // a lead changes while the read is running
    const fresh = await LeadsCache.load("list", async () => ({
      ok: true as const,
      value: ["new"],
    }));
    finish(["old"]);
    await slow;

    assert.deepEqual(fresh, { ok: true, value: ["new"] });
    assert.deepEqual(LeadsCache.get("list"), ["new"]);
  });
});
