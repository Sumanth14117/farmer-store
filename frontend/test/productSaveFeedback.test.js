import test from "node:test";
import assert from "node:assert/strict";
import { applyProductSaveFeedback } from "../src/productSaveFeedback.js";

function capture(approvalStatus) {
  const calls = [];
  const message = applyProductSaveFeedback({
    reset: () => calls.push("reset"),
    setNotice: (value) => calls.push(`notice:${value}`),
    approvalStatus
  });
  return { message, calls };
}

test("save feedback distinguishes pending, rejected and approved listings", () => {
  const pending = capture("pending");
  assert.equal(pending.message, "Saved. Product is awaiting admin review.");
  assert.deepEqual(pending.calls, ["reset", "notice:Saved. Product is awaiting admin review."]);

  const rejected = capture("rejected");
  assert.match(rejected.message, /still rejected/i);
  assert.match(rejected.message, /resubmit/i);

  const approved = capture("approved");
  assert.equal(approved.message, "Product saved.");
  assert.equal(capture(undefined).message, "Product saved.");
});
