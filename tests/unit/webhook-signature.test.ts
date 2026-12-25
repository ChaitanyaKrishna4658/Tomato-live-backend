import test from "node:test";
import assert from "node:assert/strict";
import { computeWebhookSignature, verifyWebhookSignature } from "../../src/lib/webhook-signature.js";

const SECRET = "whsec_aiopen_r2_test";

test("verifies valid HMAC-SHA256 webhook signature", () => {
  const now = 1735000000;
  const rawBody = JSON.stringify({
    id: "evt_123",
    type: "payment.succeeded",
    data: { order_id: "00000000-0000-0000-0000-000000000001", amount: 250 },
  });
  const sig = computeWebhookSignature(SECRET, now, rawBody);
  const res = verifyWebhookSignature({
    header: `t=${now},v1=${sig}`,
    rawBody,
    secret: SECRET,
    toleranceSeconds: 300,
    nowUnixSeconds: now + 10,
  });
  assert.equal(res.valid, true);
});

test("rejects tampered payload body", () => {
  const now = 1735000000;
  const rawBody = JSON.stringify({ id: "evt_1", amount: 100 });
  const tampered = JSON.stringify({ id: "evt_1", amount: 9999 });
  const sig = computeWebhookSignature(SECRET, now, rawBody);
  const res = verifyWebhookSignature({
    header: `t=${now},v1=${sig}`,
    rawBody: tampered,
    secret: SECRET,
    toleranceSeconds: 300,
    nowUnixSeconds: now,
  });
  assert.equal(res.valid, false);
  assert.equal(res.reason, "SIGNATURE_MISMATCH");
});

test("rejects replayed signature outside timestamp tolerance window", () => {
  const oldTs = 1735000000;
  const rawBody = JSON.stringify({ id: "evt_old" });
  const sig = computeWebhookSignature(SECRET, oldTs, rawBody);
  const res = verifyWebhookSignature({
    header: `t=${oldTs},v1=${sig}`,
    rawBody,
    secret: SECRET,
    toleranceSeconds: 300,
    nowUnixSeconds: oldTs + 301,
  });
  assert.equal(res.valid, false);
  assert.equal(res.reason, "TIMESTAMP_OUT_OF_RANGE");
});

test("rejects missing and malformed headers", () => {
  assert.equal(
    verifyWebhookSignature({
      header: undefined,
      rawBody: "{}",
      secret: SECRET,
      toleranceSeconds: 300,
    }).reason,
    "MISSING_HEADER"
  );
  assert.equal(
    verifyWebhookSignature({
      header: "v1=not-a-valid-hex",
      rawBody: "{}",
      secret: SECRET,
      toleranceSeconds: 300,
    }).reason,
    "MALFORMED_HEADER"
  );
});
