import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DB_Product } from "./product";
import { Product } from "../types/product";

// Each call has a simulated 2s latency, so look products up in parallel.
describe("DB_Product", () => {
  it("looks products up by id, not by array position", async () => {
    const found = await Promise.all([1, 2, 3].map(DB_Product.getProductById));
    assert.deepEqual(
      found.map((p) => p?.id),
      [1, 2, 3],
    );
  });

  it("returns null for ids that don't exist", async () => {
    const found = await Promise.all([0, 4].map(DB_Product.getProductById));
    assert.deepEqual(found, [null, null]);
  });

  it("updates the matching product and never changes its id", async () => {
    const changes = { id: 99, price: 50 } as Product;
    const updated = await DB_Product.updateDirectly(3, changes);
    assert.equal(updated.id, 3);
    assert.equal(updated.price, 50);
    assert.deepEqual(await DB_Product.getProductById(3), updated);
  });
});
