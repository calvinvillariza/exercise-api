import path from "path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import * as avro from "avsc";
import { Result } from "../types/result";
import { SalesforceError, Session } from "./salesforce.service";

/** Salesforce's own definition of its Pub/Sub API (CC0 licensed), from
 * https://github.com/forcedotcom/pub-sub-api */
const PROTO_PATH = path.join(__dirname, "../../proto/pubsub_api.proto");
const TOPIC = "/data/LeadChangeEvent";

/** Flow control: Salesforce sends only as many events as we ask for. 100 is
 * the most one request may ask for; top up when half are used. */
const BATCH = 100;
const LOW_WATER = 50;
const CALL_TIMEOUT_MS = 10_000;
/** Salesforce sends an empty message at least every 270s. Hearing nothing for
 * longer means the connection is dead, even if it still looks open. */
const SILENCE_LIMIT_MS = 330_000;
/** A connection that lasted this long was healthy, so retry quickly again. */
const HEALTHY_MS = 60_000;

export type LeadChange =
  "created" | "updated" | "deleted" | "restored" | "changed";

type FetchResponse = {
  events: { event: { schema_id: string; payload: Buffer } | null }[];
  pending_num_requested: number;
};
type Unary<Req, Res> = (
  request: Req,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: (err: grpc.ServiceError | null, response: Res) => void,
) => void;
type PubSubClient = grpc.Client & {
  GetTopic: Unary<{ topic_name: string }, { can_subscribe: boolean }>;
  GetSchema: Unary<{ schema_id: string }, { schema_json: string }>;
  Subscribe: (
    metadata: grpc.Metadata,
  ) => grpc.ClientDuplexStream<object, FetchResponse>;
};

export type LeadStreamConfig = {
  endpoint: string;
  credentials: grpc.ChannelCredentials;
  getSession: () => Promise<Result<Session, SalesforceError>>;
  dropSession: (used: Session) => void;
  onChange: (change: LeadChange) => void;
  /** `true` once subscribed, `false` when the connection is lost. */
  onLive: (live: boolean) => void;
  /** First retry delay; doubles up to `maxRetryMs`. */
  minRetryMs?: number;
  maxRetryMs?: number;
};

export const loadPubSub = () => {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
  });
  const root = grpc.loadPackageDefinition(definition) as unknown as {
    eventbus: { v1: { PubSub: grpc.ServiceClientConstructor } };
  };

  return root.eventbus.v1.PubSub;
};

/** Avro's 64-bit numbers can exceed what a JS number holds exactly, so read
 * them as BigInt instead of letting avsc throw on large ones. */
const longType = avro.types.LongType.__with({
  fromBuffer: (buf: Buffer) => buf.readBigInt64LE(),
  toBuffer: (n: bigint) => {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64LE(n);
    return buf;
  },
  fromJSON: BigInt,
  toJSON: Number,
  isValid: (n: unknown) => typeof n === "bigint",
  compare: (a: bigint, b: bigint) => (a === b ? 0 : a < b ? -1 : 1),
});

export const parseSchema = (json: string) =>
  avro.Type.forSchema(JSON.parse(json), { registry: { long: longType } });

const CHANGES: Record<string, LeadChange> = {
  CREATE: "created",
  UPDATE: "updated",
  DELETE: "deleted",
  UNDELETE: "restored",
};

/** Subscribes to Lead changes through Salesforce's Pub/Sub API (gRPC) and
 * reconnects by itself.
 *
 * It always starts from "now" instead of replaying missed events. We use an
 * event only as a signal to reload the list, and one reload after reconnecting
 * covers everything missed, so there is no position to store. */
export const createLeadStream = (config: LeadStreamConfig) => {
  const { minRetryMs = 1_000, maxRetryMs = 60_000 } = config;
  const PubSub = loadPubSub();
  const schemas = new Map<string, avro.Type>();
  let client: PubSubClient | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let failures = 0;
  let stopped = false;

  const unary = <Req, Res>(
    method: Unary<Req, Res>,
    request: Req,
    metadata: grpc.Metadata,
  ) =>
    new Promise<Res>((resolve, reject) =>
      method.call(
        client,
        request,
        metadata,
        { deadline: Date.now() + CALL_TIMEOUT_MS },
        (err, response) => (err ? reject(err) : resolve(response)),
      ),
    );

  /** Events are packed with Avro: compact bytes that can only be read with the
   * matching schema, which is fetched once and kept. */
  const readChange = async (
    event: { schema_id: string; payload: Buffer },
    metadata: grpc.Metadata,
  ): Promise<LeadChange> => {
    try {
      let schema = schemas.get(event.schema_id);
      if (!schema) {
        const { schema_json } = await unary(
          client!.GetSchema,
          { schema_id: event.schema_id },
          metadata,
        );
        schema = parseSchema(schema_json);
        schemas.set(event.schema_id, schema);
      }
      const { ChangeEventHeader } = schema.fromBuffer(event.payload);

      return CHANGES[ChangeEventHeader.changeType] ?? "changed";
    } catch (err) {
      // Something did change, even if we can't tell what.
      console.error(`[lead-stream] could not read an event: ${err}`);
      return "changed";
    }
  };

  /** Runs one subscription; settles by throwing when it ends. */
  const subscribe = async (session: Session) => {
    const metadata = new grpc.Metadata();
    metadata.set("accesstoken", session.accessToken);
    metadata.set("instanceurl", session.instanceUrl);
    metadata.set("tenantid", session.orgId);

    // Subscribe says nothing until the first event, so ask about the topic
    // first: this fails at once if the login or the CDC setup is wrong.
    const topic = await unary(
      client!.GetTopic,
      { topic_name: TOPIC },
      metadata,
    );
    if (!topic.can_subscribe) throw new Error(`not allowed to read ${TOPIC}`);
    if (stopped) return;

    const stream = client!.Subscribe(metadata);
    let silence: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(
        () => stream.destroy(new Error("connection went silent")),
        SILENCE_LIMIT_MS,
      );
      silence.unref();
    };

    try {
      await new Promise<void>((_resolve, reject) => {
        stream.on("data", (response: FetchResponse) => {
          heard();
          for (const { event } of response.events)
            if (event) void readChange(event, metadata).then(config.onChange);

          if (response.pending_num_requested < LOW_WATER)
            stream.write({
              topic_name: TOPIC,
              num_requested: BATCH - response.pending_num_requested,
            });
        });
        stream.on("error", reject);
        stream.on("end", () => reject(new Error("stream ended")));

        heard();
        stream.write({
          topic_name: TOPIC,
          replay_preset: "LATEST",
          num_requested: BATCH,
        });
        console.log(`[lead-stream] subscribed to ${TOPIC}`);
        config.onLive(true);
      });
    } finally {
      clearTimeout(silence);
      config.onLive(false);
    }
  };

  const connect = async () => {
    const startedAt = Date.now();
    const session = await config.getSession();
    if (stopped) return;

    let reason: string;
    if (session.ok) {
      client ??= new PubSub(
        config.endpoint,
        config.credentials,
      ) as unknown as PubSubClient;
      try {
        await subscribe(session.value);
        return; // only when stopped
      } catch (err) {
        reason = String(err);
        if ((err as grpc.ServiceError).code === grpc.status.UNAUTHENTICATED)
          config.dropSession(session.value); // expired: log in again
      }
    } else {
      reason = `${session.error.kind}: ${session.error.detail}`;
    }
    if (stopped) return;

    if (Date.now() - startedAt > HEALTHY_MS) failures = 0;
    const ceiling = Math.min(maxRetryMs, minRetryMs * 2 ** failures++);
    // Random, so that many servers don't all reconnect at the same moment.
    const delay = Math.round(ceiling * (0.5 + Math.random() / 2));
    console.error(`[lead-stream] ${reason}; retrying in ${delay}ms`);
    retryTimer = setTimeout(connect, delay);
    retryTimer.unref();
  };

  return {
    start: () => void connect(),
    stop: () => {
      stopped = true;
      clearTimeout(retryTimer);
      client?.close();
    },
  };
};
