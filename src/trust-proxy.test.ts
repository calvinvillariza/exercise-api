/**
 * Rate limiting behind a proxy. node:test runs each file in its own process,
 * so setting TRUST_PROXY here (before loading the app) doesn't leak.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";

const remaining = (res: request.Response) =>
  Number(res.headers["ratelimit-remaining"]);

const URL = "/api/exercise/generic-constrain?input=1";

describe("rate limiter behind a proxy (TRUST_PROXY=1)", () => {
  let app: Express;

  before(async () => {
    process.env.TRUST_PROXY = "1";
    app = (await import("./app")).default;
  });

  it("gives each forwarded client IP its own bucket", async () => {
    const a1 = await request(app)
      .get(URL)
      .set("X-Forwarded-For", "203.0.113.1");
    const a2 = await request(app)
      .get(URL)
      .set("X-Forwarded-For", "203.0.113.1");
    const b1 = await request(app)
      .get(URL)
      .set("X-Forwarded-For", "203.0.113.2");

    assert.equal(remaining(a2), remaining(a1) - 1); // same client: shared
    assert.equal(remaining(b1), remaining(a1)); // other client: fresh bucket
  });
});
