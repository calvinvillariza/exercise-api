import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { escapeSoqlLike } from "./soql.helper";

describe("escapeSoqlLike", () => {
  it("leaves ordinary text alone", () => {
    assert.equal(escapeSoqlLike("Acme Corp"), "Acme Corp");
  });

  it("escapes quotes and backslashes, so input can't end the string", () => {
    assert.equal(escapeSoqlLike("O'Brien"), "O\\'Brien");
    // Without escaping the backslash too, \' would become \\' and break out.
    assert.equal(escapeSoqlLike("\\'"), "\\\\\\'");
  });

  it("escapes LIKE wildcards", () => {
    assert.equal(escapeSoqlLike("100%_"), "100\\%\\_");
  });
});
