import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatMissingEnvWarning } from "./env";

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
