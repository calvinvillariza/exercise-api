import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatMissingEnvWarning, parseTrustProxy } from "./env";

describe("formatMissingEnvWarning", () => {
  it("returns null when nothing is missing", () => {
    assert.equal(formatMissingEnvWarning([], false), null);
  });

  it("lists each missing variable with its fallback", () => {
    const msg = formatMissingEnvWarning(
      [
        { name: "IDP_ISSUER", fallback: "http://localhost:4000" },
        { name: "PORT", fallback: "3000" },
      ],
      false,
    );

    assert.ok(msg);
    assert.match(msg, /2 environment variable\(s\) not set/);
    assert.match(msg, /IDP_ISSUER\s+→ using default: http:\/\/localhost:4000/);
    assert.match(msg, /PORT\s+→ using default: 3000/);
    assert.match(msg, /Fine for local development/);
  });

  it("warns more strongly in production", () => {
    const msg = formatMissingEnvWarning(
      [{ name: "PUBLIC_URL", fallback: "http://localhost:8686" }],
      true,
    );

    assert.match(msg ?? "", /probably wrong/);
  });
});

describe("parseTrustProxy", () => {
  it("defaults to 1 hop on Render and off elsewhere", () => {
    assert.equal(parseTrustProxy(undefined, true), 1);
    assert.equal(parseTrustProxy(undefined, false), false);
    assert.equal(parseTrustProxy("  ", false), false);
  });

  it("accepts true/false and hop counts", () => {
    assert.equal(parseTrustProxy("false", true), false);
    assert.equal(parseTrustProxy("TRUE", false), true);
    assert.equal(parseTrustProxy("2", false), 2);
    assert.equal(parseTrustProxy("0", true), 0);
  });

  it("rejects anything else", () => {
    assert.throws(() => parseTrustProxy("yes", false), /Invalid TRUST_PROXY/);
    assert.throws(() => parseTrustProxy("-1", false), /Invalid TRUST_PROXY/);
  });
});
