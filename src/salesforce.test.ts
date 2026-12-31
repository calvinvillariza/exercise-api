import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import type { Express } from "express";
import request from "supertest";
import type { SalesforceConfig } from "./services/salesforce.service";

/** Runs against the real mock server on a free port. The SF_* variables are set
 * BEFORE the app is imported, so a developer's .env (dotenv never overrides
 * existing values) can't point these tests at a real org. */
let mock: ChildProcess;
let config: SalesforceConfig;
let app: Express;
let createClient: typeof import("./services/salesforce.service").createSalesforceClient;

const credentials = { clientId: "test-id", clientSecret: "test-secret" };

const startMock = () =>
  new Promise<string>((resolve, reject) => {
    mock = spawn(
      process.execPath,
      [path.join(__dirname, "..", "external", "salesforce-server.js")],
      {
        env: {
          PATH: process.env.PATH,
          PORT: "0",
          SF_CLIENT_ID: credentials.clientId,
          SF_CLIENT_SECRET: credentials.clientSecret,
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    mock.once("error", reject);
    mock.once("exit", (code) => reject(new Error(`mock exited: ${code}`)));
    mock.stdout!.on("data", (chunk) => {
      const url = /running at (http:\S+)/.exec(String(chunk))?.[1];
      if (url) resolve(url);
    });
  });

/** Counts token requests made while `fn` runs. */
const countTokenRequests = async (fn: () => Promise<void>) => {
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = (input, init) => {
    if (String(input).endsWith("/services/oauth2/token")) count++;
    return original(input, init);
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return count;
};

const expireTokens = () =>
  fetch(`${config.loginUrl}/mock/expire-tokens`, { method: "POST" });

before(async () => {
  const loginUrl = await startMock();
  config = { loginUrl, ...credentials, apiVersion: "v66.0" };

  process.env.SF_LOGIN_URL = loginUrl;
  process.env.SF_CLIENT_ID = credentials.clientId;
  process.env.SF_CLIENT_SECRET = credentials.clientSecret;
  process.env.SF_API_VERSION = config.apiVersion;

  ({ createSalesforceClient: createClient } =
    await import("./services/salesforce.service"));
  app = (await import("./app")).default;
});

after(() => mock.kill());

describe("Salesforce client", () => {
  it("shares one token across concurrent and later calls", async () => {
    const client = createClient(config);

    const count = await countTokenRequests(async () => {
      const results = await Promise.all([
        client.getLimits(),
        client.getLimits(),
        client.getLimits(),
      ]);
      assert.ok(results.every((r) => r.ok));
      assert.ok((await client.getLimits()).ok);
    });

    assert.equal(count, 1);
  });

  it("gets a new token and retries when the old one has expired", async () => {
    const client = createClient(config);
    assert.ok((await client.getLimits()).ok);
    await expireTokens();

    const count = await countTokenRequests(async () => {
      assert.ok((await client.getLimits()).ok);
    });

    assert.equal(count, 1);
  });

  it("gives up after one retry if every token is refused", async () => {
    const client = createClient(config);
    const original = globalThis.fetch;
    let apiCalls = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/limits")) {
        apiCalls++;
        return Response.json([{ errorCode: "INVALID_SESSION_ID" }], {
          status: 401,
        });
      }
      return original(input, init);
    };

    try {
      const result = await client.getLimits();
      assert.ok(!result.ok);
      assert.equal(result.error.kind, "auth");
      assert.equal(apiCalls, 2);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("reports wrong credentials as an auth error, without the secret", async () => {
    const result = await createClient({
      ...config,
      clientSecret: "wrong-secret",
    }).getLimits();

    assert.ok(!result.ok);
    assert.equal(result.error.kind, "auth");
    assert.match(result.error.detail, /invalid_client/);
    assert.doesNotMatch(result.error.detail, /wrong-secret/);
  });

  it("reports an unreachable server as unavailable", async () => {
    const result = await createClient({
      ...config,
      loginUrl: "http://127.0.0.1:1",
    }).getLimits();

    assert.ok(!result.ok);
    assert.equal(result.error.kind, "unavailable");
  });
});

describe("GET /api/exercise/salesforce/status", () => {
  it("reports the connection, then serves it from cache", async () => {
    const first = await request(app).get("/api/exercise/salesforce/status");
    assert.equal(first.status, 200);
    assert.equal(first.body.connected, true);
    assert.equal(first.body.source, "salesforce");
    assert.equal(first.body.dailyApiRequests.max, 15000);

    const second = await request(app).get("/api/exercise/salesforce/status");
    assert.equal(second.body.source, "cache");
  });

  it("never exposes the access token through the public cache dump", async () => {
    const dump = await request(app).get("/api/exercise/cache/debug-dump");

    assert.match(dump.text, /salesforce_status/);
    assert.doesNotMatch(dump.text, /mock-[0-9a-f]{48}/);
  });
});

describe("GET /api/exercise/salesforce/leads", () => {
  const url = "/api/exercise/salesforce/leads";
  const search = (company: string) => request(app).get(url).query({ company });

  it("lists leads with only the public fields, then serves the cache", async () => {
    const first = await request(app).get(url);
    assert.equal(first.status, 200);
    assert.equal(first.body.source, "salesforce");
    assert.equal(first.body.leads.length, 3);
    assert.deepEqual(Object.keys(first.body.leads[0]).sort(), [
      "company",
      "id",
      "name",
      "status",
    ]);

    const second = await request(app).get(url);
    assert.equal(second.body.source, "cache");
    assert.deepEqual(second.body.leads, first.body.leads);
  });

  it("filters by company, treating quotes and wildcards as plain text", async () => {
    const names = async (company: string) =>
      (await search(company)).body.leads.map((l: { name: string }) => l.name);

    assert.deepEqual(await names("acme"), ["Ana Reyes"]);
    assert.deepEqual(await names("O'Brien"), ["Sam O'Brien"]);
    assert.deepEqual(await names("%"), ["Kim Lee"]);
  });

  it("does not let input change the query (SOQL injection)", async () => {
    const res = await search("x' OR Name LIKE '");

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.leads, []);
  });

  it("rejects repeated and overlong values", async () => {
    const repeated = await request(app).get(`${url}?company=a&company=b`);
    assert.equal(repeated.status, 400);
    assert.equal((await search("a".repeat(51))).status, 400);
  });

  it("limits searches more tightly, but not the cached list", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await search("acme")).status);

    assert.equal(statuses[10], 429);
    assert.equal((await request(app).get(url)).status, 200);
  });
});
