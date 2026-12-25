import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { computeWebhookSignature } from "../../src/lib/webhook-signature.js";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

async function jsonReq(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${path}`, opts);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

function signedWebhookHeaders(rawBody: string, ts = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  const sig = computeWebhookSignature(secret, ts, rawBody);
  return {
    "Content-Type": "application/json",
    "X-Signature": `t=${ts},v1=${sig}`,
  };
}

test("end-to-end flow: idempotency, signed webhook, state machine, SSE tracking, AI support", async () => {
  const near = { lat: 12.9716, lng: 77.5946 };

  // 1. Seed actors via eval hook
  const seeded = await jsonReq("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 }),
  });
  assert.equal(seeded.status, 201);
  const rider = seeded.body.riders[0];
  const restaurant = seeded.body.restaurants[0];
  const customer = seeded.body.customers[0];

  // 2. Idempotent order creation
  const idemKey = `test-idem-${crypto.randomUUID()}`;
  const orderPayload = {
    restaurant_id: restaurant.id,
    items: [{ name: "Margherita Pizza", quantity: 2, price: 250 }],
    total: 500,
    delivery_lat: near.lat + 0.015,
    delivery_lng: near.lng + 0.015,
  };
  const order1 = await jsonReq("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${customer.token}`,
      "Idempotency-Key": idemKey,
    },
    body: JSON.stringify(orderPayload),
  });
  const order2 = await jsonReq("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${customer.token}`,
      "Idempotency-Key": idemKey,
    },
    body: JSON.stringify(orderPayload),
  });
  assert.equal(order1.status, 201);
  assert.equal(order2.status, 200);
  assert.equal(order1.body.id, order2.body.id);
  assert.equal(order1.body.status, "PLACED");
  assert.equal(order1.body.total, 500);

  const orderId = order1.body.id;

  // 3. Cannot accept order before payment succeeds
  const prematureAccept = await jsonReq(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  assert.equal(prematureAccept.status, 409);

  // 4. Forged & replayed webhooks rejected (401)
  const evtBody = JSON.stringify({
    id: `evt-${crypto.randomUUID()}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount: 500 },
  });
  const forged = await jsonReq("/api/payments/webhook", {
    method: "POST",
    headers: signedWebhookHeaders(evtBody, Math.floor(Date.now() / 1000), "wrong_secret"),
    body: evtBody,
  });
  assert.equal(forged.status, 401);

  const replayedOld = await jsonReq("/api/payments/webhook", {
    method: "POST",
    headers: signedWebhookHeaders(evtBody, Math.floor(Date.now() / 1000) - 900),
    body: evtBody,
  });
  assert.equal(replayedOld.status, 401);

  // 5. Valid webhook accepted + duplicate processed idempotently
  const paid = await jsonReq("/api/payments/webhook", {
    method: "POST",
    headers: signedWebhookHeaders(evtBody),
    body: evtBody,
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.order_status, "ACCEPTED");

  const dup = await jsonReq("/api/payments/webhook", {
    method: "POST",
    headers: signedWebhookHeaders(evtBody),
    body: evtBody,
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);

  // 6. Mark READY -> triggers async dispatch
  const ready = await jsonReq(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: "READY" }),
  });
  assert.equal(ready.status, 200);
  assert.equal(ready.body.status, "READY");

  // Poll offers for seeded riders until offer arrives
  let winningOffer: { offer_id: string; order_id: string } | null = null;
  let winningRider = rider;
  for (let i = 0; i < 20 && !winningOffer; i++) {
    for (const r of seeded.body.riders) {
      const offersRes = await jsonReq(`/api/riders/${r.id}/offers`, {
        headers: { Authorization: `Bearer ${r.token}` },
      });
      const match = (offersRes.body.offers ?? []).find((o: any) => o.order_id === orderId);
      if (match) {
        winningOffer = match;
        winningRider = r;
        break;
      }
    }
    if (!winningOffer) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(winningOffer, "Expected async dispatch to create an offer");

  // 7. Race condition test: 5 parallel accepts on the same offer -> strictly 1 succeeds!
  const raceResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      jsonReq(`/api/riders/${winningRider.id}/offers/${winningOffer!.offer_id}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${winningRider.token}` },
      })
    )
  );
  const wins = raceResults.filter((r) => r.status === 200);
  const conflicts = raceResults.filter((r) => r.status === 409);
  assert.equal(wins.length, 1, "Strictly ONE concurrent accept must win");
  assert.equal(conflicts.length, 4, "Remaining concurrent accepts must fail with 409");

  // 8. Pick up order -> check AI support grounded answer
  const pickedUp = await jsonReq(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningRider.token}` },
    body: JSON.stringify({ status: "PICKED_UP" }),
  });
  assert.equal(pickedUp.status, 200);

  const support = await jsonReq("/api/support/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer.token}` },
    body: JSON.stringify({ order_id: orderId, question: "Where is my order and why is it late?" }),
  });
  assert.equal(support.status, 200);
  assert.equal(support.body.grounded_status, "PICKED_UP");
  assert.ok(support.body.answer.includes("PICKED_UP"));
  assert.ok(Array.isArray(support.body.tool_calls) && support.body.tool_calls.length >= 3);

  // 9. SSE stream delivers snapshot + live location update
  const abort = new AbortController();
  const sseRes = await fetch(`${BASE_URL}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${customer.token}` },
    signal: abort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let collected = "";

  // Read initial snapshot
  const firstChunk = await reader.read();
  collected += decoder.decode(firstChunk.value);
  assert.ok(collected.includes("event: snapshot"));

  // Push rider GPS ping -> should stream live location event
  await jsonReq(`/api/riders/${winningRider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningRider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.008, lng: near.lng + 0.008, speed_mps: 7 }),
  });

  const secondChunk = await reader.read();
  collected += decoder.decode(secondChunk.value);
  abort.abort();
  assert.ok(collected.includes("event: location"), "Expected live location SSE event");

  // 10. Deliver order & reject illegal reverse transition
  const delivered = await jsonReq(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningRider.token}` },
    body: JSON.stringify({ status: "DELIVERED" }),
  });
  assert.equal(delivered.status, 200);

  const reverse = await jsonReq(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningRider.token}` },
    body: JSON.stringify({ status: "PICKED_UP" }),
  });
  assert.equal(reverse.status, 409);
});
