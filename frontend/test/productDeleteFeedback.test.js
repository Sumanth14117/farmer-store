import test from "node:test";
import assert from "node:assert/strict";
import { productDeleteNotice } from "../src/productDeleteFeedback.js";

test("delete feedback surfaces archival instead of claiming a hard delete", () => {
  assert.equal(
    productDeleteNotice({ archived: true, message: "Product archived. Its moderation history and audit trail are preserved." }),
    "Product archived. Its moderation history and audit trail are preserved."
  );
  assert.equal(productDeleteNotice(undefined), "Product deleted.");
  assert.equal(productDeleteNotice({}), "Product deleted.");
});
