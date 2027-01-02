import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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

const ACCESS_CODE = "test-access-code";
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
  process.env.DASHBOARD_ACCESS_CODE = ACCESS_CODE;
  // Lets a test act as several visitors through X-Forwarded-For.
  process.env.TRUST_PROXY = "1";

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
      "rating",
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

describe("POST /api/exercise/salesforce/leads", () => {
  const url = "/api/exercise/salesforce/leads";
  const newLead = () => ({
    requestId: randomUUID(),
    firstName: "Test",
    lastName: "Visitor",
    company: "Example Ltd",
  });
  const post = (body: object, ip: string) =>
    request(app).post(url).set("X-Forwarded-For", ip).send(body);
  const limits = async (ip: string) =>
    (await request(app).get(`${url}/limits`).set("X-Forwarded-For", ip)).body;

  it("creates a lead, shows it at once, and reports what's left", async () => {
    const ip = "198.51.100.1";
    const before = await limits(ip);
    assert.equal(before.limits.visitor.remaining, 5);
    assert.equal(before.limits.daily.remaining, 20);
    assert.match(before.notice, /made-up/);

    await request(app).get(url); // fill the list cache
    const res = await post(newLead(), ip);
    assert.equal(res.status, 201);
    assert.equal(res.body.created, true);
    assert.equal(res.body.limits.visitor.remaining, 4);
    assert.equal(res.body.limits.daily.remaining, 19);

    const list = await request(app).get(url);
    assert.equal(list.body.leads[0].name, "Test Visitor");
    assert.equal(list.body.leads[0].rating, "Warm");
    assert.deepEqual((await limits(ip)).limits, res.body.limits);
  });

  it("does not create a duplicate on retry or double-click", async () => {
    const ip = "198.51.100.2";
    const lead = newLead();
    const start = (await limits(ip)).limits.daily.remaining;

    await Promise.all([post(lead, ip), post(lead, ip)]);
    const retry = await post(lead, ip);

    assert.equal(retry.status, 200);
    assert.equal(retry.body.created, false);
    assert.equal((await limits(ip)).limits.daily.remaining, start - 1);
  });

  it("rejects bad input without using up the visitor's limit", async () => {
    const ip = "198.51.100.3";
    const bad = [
      {},
      { ...newLead(), requestId: "x' OR Name != '" },
      { ...newLead(), lastName: "  " },
      { ...newLead(), company: ["a"] },
      { ...newLead(), lastName: "a".repeat(81) },
    ];

    for (const body of bad) {
      const res = await post(body, ip);
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "invalid_input");
    }
    assert.equal((await limits(ip)).limits.visitor.remaining, 5);
  });

  it("tells a visitor who hits the hourly limit when to try again", async () => {
    const ip = "198.51.100.4";
    const lead = newLead();
    for (let i = 0; i < 5; i++) assert.ok((await post(lead, ip)).ok);

    const blocked = await post(lead, ip);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "visitor_limit");
    assert.match(blocked.body.message, /5 demo requests per hour.*60 minute/);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal((await limits(ip)).limits.visitor.remaining, 0);

    assert.equal((await limits("198.51.100.5")).limits.visitor.remaining, 5);
  });

  it("stops at the daily limit, but still accepts a retry", async () => {
    const client = createClient(config);
    const lead = newLead();
    assert.equal((await post(lead, "198.51.100.6")).status, 201);

    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const count = await client.countDemoRequests(midnight);
    assert.ok(count.ok);
    for (let i = count.value; i < 20; i++)
      assert.ok((await client.upsertLead(newLead())).ok);

    const blocked = await post(newLead(), "198.51.100.6");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "daily_limit");
    assert.equal(blocked.body.limits.daily.remaining, 0);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);

    assert.equal((await post(lead, "198.51.100.6")).status, 200);
  });
});

describe("POST /api/exercise/salesforce/visitors", () => {
  const url = "/api/exercise/salesforce/visitors";
  const newVisitor = () => ({
    requestId: randomUUID(),
    name: "Test Visitor",
    company: "Example Ltd",
    email: "visitor@example.com",
  });
  const post = (body: object, ip: string) =>
    request(app).post(url).set("X-Forwarded-For", ip).send(body);
  const stored = async () =>
    (await (await fetch(`${config.loginUrl}/mock/visitors`)).json()) as Record<
      string,
      string
    >[];

  it("stores a visitor once, even on double-click and retry", async () => {
    const ip = "203.0.113.1";
    const visitor = newVisitor();

    const replies = await Promise.all([post(visitor, ip), post(visitor, ip)]);
    replies.push(await post(visitor, ip));
    for (const res of replies) {
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { received: true });
    }

    const matches = (await stored()).filter(
      (v) => v.External_Id__c === visitor.requestId,
    );
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.Name, visitor.name);
    assert.equal(matches[0]!.Company__c, visitor.company);
    assert.equal(matches[0]!.Email__c, visitor.email);
  });

  it("accepts a visitor without an email", async () => {
    const visitor = { ...newVisitor(), email: undefined };
    assert.equal((await post(visitor, "203.0.113.2")).status, 200);
    assert.equal((await stored()).pop()!.Email__c, null);
  });

  it("rejects bad input without using up the limit", async () => {
    const ip = "203.0.113.3";
    const bad = [
      {},
      { ...newVisitor(), requestId: "x' OR Name != '" },
      { ...newVisitor(), name: "  " },
      { ...newVisitor(), company: ["a"] },
      { ...newVisitor(), name: "a".repeat(81) },
      { ...newVisitor(), email: "not-an-email" },
      { ...newVisitor(), email: `${"a".repeat(80)}@example.com` },
    ];
    for (const body of bad) {
      const res = await post(body, ip);
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "invalid_input");
    }

    const visitor = newVisitor();
    for (let i = 0; i < 5; i++)
      assert.equal((await post(visitor, ip)).status, 200);
    const blocked = await post(visitor, ip);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "visitor_limit");
  });

  it("never returns, caches or logs visitor data", async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(" "));
    try {
      const refused = { ...newVisitor(), email: "secret@example.invalid" };
      const res = await post(refused, "203.0.113.4");
      assert.equal(res.status, 502);
      assert.deepEqual(res.body, { error: "api" });
    } finally {
      console.error = original;
    }
    assert.deepEqual(logged, ["[visitors] api: 400 INVALID_EMAIL_ADDRESS"]);

    assert.equal((await request(app).get(url)).status, 401);
    const dump = await request(app).get("/api/exercise/cache/debug-dump");
    assert.equal(dump.status, 200);
    assert.doesNotMatch(dump.text, /Test Visitor|visitor@example/);
  });

  it("stops at the daily limit, but still accepts a retry", async () => {
    const client = createClient(config);
    const visitor = newVisitor();
    assert.equal((await post(visitor, "203.0.113.5")).status, 200);

    for (let i = (await stored()).length; i < 20; i++)
      assert.ok((await client.upsertVisitor(newVisitor())).ok);

    const blocked = await post(newVisitor(), "203.0.113.5");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "visitors_full");
    assert.equal((await post(visitor, "203.0.113.5")).status, 200);
  });

  it("stops when 1,000 are stored, whatever day they came", async () => {
    const original = globalThis.fetch;
    let total = 999;
    // Pretends nobody came today but `total` are already stored.
    globalThis.fetch = (input, init) => {
      const q = new URL(String(input)).searchParams.get("q");
      if (!q) return original(input, init);
      const totalSize = q.includes("CreatedDate") ? 0 : total;
      return Promise.resolve(Response.json({ totalSize, records: [] }));
    };
    try {
      assert.equal((await post(newVisitor(), "203.0.113.6")).status, 200);
      total = 1000;
      assert.equal((await post(newVisitor(), "203.0.113.6")).status, 429);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("GET /api/exercise/salesforce/visitors", () => {
  const url = "/api/exercise/salesforce/visitors";
  const get = (code: string | undefined, ip: string) => {
    const req = request(app).get(url).set("X-Forwarded-For", ip);
    return code === undefined ? req : req.set("X-Access-Code", code);
  };

  it("returns visitors, newest first, for the right code only", async () => {
    const res = await get(ACCESS_CODE, "192.0.2.1");
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.ok(res.body.visitors.length > 1);
    assert.deepEqual(Object.keys(res.body.visitors[0]).sort(), [
      "company",
      "createdAt",
      "email",
      "id",
      "name",
    ]);
    const dates = res.body.visitors.map(
      (v: { createdAt: string }) => v.createdAt,
    );
    assert.deepEqual(dates, [...dates].sort().reverse());

    const wrong = [undefined, "", ACCESS_CODE.slice(0, -1), `${ACCESS_CODE}x`];
    for (const code of wrong) {
      const refused = await get(code, "192.0.2.2");
      assert.equal(refused.status, 401);
      assert.deepEqual(Object.keys(refused.body), ["error", "message"]);
    }
  });

  it("does not accept the code in the URL", async () => {
    const res = await request(app)
      .get(`${url}?code=${ACCESS_CODE}&X-Access-Code=${ACCESS_CODE}`)
      .set("X-Forwarded-For", "192.0.2.3");
    assert.equal(res.status, 401);
  });

  it("keeps visitors out of the public cache", async () => {
    await get(ACCESS_CODE, "192.0.2.1");
    const dump = await request(app).get("/api/exercise/cache/debug-dump");
    assert.doesNotMatch(dump.text, /Test Visitor|visitor@example/);
  });

  it("never counts right codes, but blocks after 5 wrong ones", async () => {
    const ip = "192.0.2.4";
    for (let i = 0; i < 8; i++)
      assert.equal((await get(ACCESS_CODE, ip)).status, 200);

    // At the same time, so guesses can't slip through in parallel.
    const guesses = await Promise.all(
      Array.from({ length: 12 }, (_, i) => get(`wrong-code-${i}`, ip)),
    );
    assert.equal(guesses.filter((r) => r.status === 401).length, 5);
    assert.equal(guesses.filter((r) => r.status === 429).length, 7);

    // Blocked means blocked, or a lucky guess would still get in.
    assert.equal((await get(ACCESS_CODE, ip)).status, 429);
    assert.equal((await get(ACCESS_CODE, "192.0.2.5")).status, 200);
  });

  it("limits wrong codes from many addresses together", async () => {
    let blocked = false;
    for (let i = 0; i < 51 && !blocked; i++)
      blocked = (await get("wrong", `192.0.2.${100 + i}`)).status === 429;
    assert.ok(blocked);
  });
});

// Runs last: the daily limit is used up by now, so this also proves it recovers.
describe("POST /api/exercise/salesforce/reset", () => {
  const base = "/api/exercise/salesforce";
  const reset = (ip: string) =>
    request(app).post(`${base}/reset`).set("X-Forwarded-For", ip);
  const leads = async () =>
    (await request(app).get(`${base}/leads`)).body.leads as { name: string }[];

  it("deletes only leads created here and restores all limits", async () => {
    const countVisitors = async () =>
      (await (await fetch(`${config.loginUrl}/mock/visitors`)).json()).length;
    const visitors = await countVisitors();
    assert.ok(visitors > 0);

    // More than one batch of 200, to cover the loop.
    const client = createClient(config);
    for (let i = 0; i < 200; i += 50)
      await Promise.all(
        Array.from({ length: 50 }, () =>
          client.upsertLead({
            requestId: randomUUID(),
            firstName: "",
            lastName: "Bulk",
            company: "Example Ltd",
          }),
        ),
      );

    const res = await reset("203.0.113.2");
    assert.equal(res.status, 200);
    assert.ok(res.body.deleted > 200);

    assert.deepEqual(
      (await leads()).map((l) => l.name),
      ["Ana Reyes", "Sam O'Brien", "Kim Lee"],
    );

    // Portfolio visitors are not leads, so a reset must leave them alone.
    assert.equal(await countVisitors(), visitors);

    // This visitor had used up their hourly limit in an earlier test.
    const { limits } = (
      await request(app)
        .get(`${base}/leads/limits`)
        .set("X-Forwarded-For", "198.51.100.4")
    ).body;
    assert.equal(limits.visitor.remaining, 5);
    assert.equal(limits.daily.remaining, 20);

    const again = await reset("203.0.113.2");
    assert.equal(again.body.deleted, 0);
  });

  it("stops instead of looping when a lead can't be deleted", async () => {
    const original = globalThis.fetch;
    let deletes = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/query?"))
        return Response.json({ records: [{ Id: "1" }, { Id: "2" }] });
      if (url.includes("/composite/sobjects")) {
        deletes++;
        return Response.json([{ success: true }, { success: false }]);
      }
      return original(input, init);
    };

    try {
      const result = await createClient(config).deleteDemoRequests();
      assert.deepEqual(result, {
        ok: true,
        value: { deleted: 1, complete: false },
      });
      assert.equal(deletes, 1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("limits resets per visitor and says when to try again", async () => {
    const ip = "203.0.113.3";
    for (let i = 0; i < 5; i++) assert.equal((await reset(ip)).status, 200);

    const blocked = await reset(ip);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "reset_limit");
    assert.match(blocked.body.message, /5 times per hour.*60 minute/);

    assert.equal((await reset("203.0.113.4")).status, 200);
  });
});
