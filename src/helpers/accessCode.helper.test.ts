import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUsableCode } from "./accessCode.helper";

describe("access code", () => {
  it("treats a missing or very short code as not set", () => {
    assert.equal(isUsableCode(""), false);
    assert.equal(isUsableCode("a".repeat(7)), false);
    assert.equal(isUsableCode("a".repeat(8)), true);
  });
});
