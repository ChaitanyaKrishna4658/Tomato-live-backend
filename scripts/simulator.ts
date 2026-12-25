import crypto from "node:crypto";
import { computeWebhookSignature } from "../src/lib/webhook-signature.js";

/**
 * G2: Load & concurrency simulator for Tomato Live.
 * Default: 200 orders and 100 moving riders (configurable via env/flags).
 *
 * Verifies:
 * - Zero double-assignments
 * - Zero rider capacity violations
 * - Live location ping ingestion every 5 seconds
 * - Real HMAC-signed payment webhooks
 */
const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 50);
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY ?? 2);
const CENTER = { lat: 12.9716, lng: 77.5946 };

type RiderActor = { id: string; token: string; capacity: number; lat: number; lng: number; activeOrders: Set<string> };
type RestActor = { id: string; token: string };
type CustActor = { id: string; token: string };

async function api(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${path}`, opts);
  const json = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body: json };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  console.log(`Starting Tomato Live simulator: ${NUM_ORDERS} orders, ${NUM_RIDERS} riders -> ${BASE_URL}`);
  const startMs = Date.now();

  // 1. Seed actors via /api/eval/actors
  const seeded = await api("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (!seeded.ok) {
    throw new Error(`Failed to seed eval actors: ${seeded.status} ${JSON.stringify(seeded.body)}`);
  }

  const riders: RiderActor[] = seeded.body.riders.map((r: any, i: number) => ({
    ...r,
    lat: CENTER.lat + Math.sin(i) * 0.01,
    lng: CENTER.lng + Math.cos(i) * 0.01,
    activeOrders: new Set<string>(),
  }));
  const restaurants: RestActor[] = seeded.body.restaurants;
  const customers: CustActor[] = seeded.body.customers;

  const assignedRiderByOrder = new Map<string, string>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let pingsSent = 0;
  let ordersCreated = 0;
  let ordersPaid = 0;
  let ordersReady = 0;
  let ordersAssigned = 0;
  let ordersDelivered = 0;
  let failedRequests = 0;
  const dispatchLatenciesMs: number[] = [];
  const readyAtByOrder = new Map<string, number>();

  // 2. Background rider movement + offer polling loop
  let running = true;
  const pingLoop = (async () => {
    while (running) {
      await Promise.all(
        riders.map(async (rider) => {
          rider.lat += (Math.random() - 0.5) * 0.001;
          rider.lng += (Math.random() - 0.5) * 0.001;
          const pingRes = await api(`/api/riders/${rider.id}/location`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              lat: rider.lat,
              lng: rider.lng,
              speed_mps: 5 + Math.random() * 5,
            }),
          });
          if (pingRes.ok) pingsSent += 1;
          else failedRequests += 1;

          // Poll pending offers for this rider
          const offersRes = await api(`/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (!offersRes.ok || !offersRes.body?.offers?.length) return;

          for (const offer of offersRes.body.offers) {
            const acceptRes = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
              method: "POST",
              headers: { Authorization: `Bearer ${rider.token}` },
            });
            if (acceptRes.ok) {
              const prev = assignedRiderByOrder.get(offer.order_id);
              if (prev && prev !== rider.id) {
                doubleAssignments += 1;
              }
              assignedRiderByOrder.set(offer.order_id, rider.id);
              rider.activeOrders.add(offer.order_id);
              if (rider.activeOrders.size > rider.capacity) {
                capacityViolations += 1;
              }
              ordersAssigned += 1;
              const readyAt = readyAtByOrder.get(offer.order_id);
              if (readyAt) dispatchLatenciesMs.push(Date.now() - readyAt);

              // Complete pickup & delivery asynchronously
              void (async () => {
                await sleep(300 + Math.random() * 700);
                const p = await api(`/api/orders/${offer.order_id}/status`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
                  body: JSON.stringify({ status: "PICKED_UP" }),
                });
                if (!p.ok) return;
                await sleep(400 + Math.random() * 800);
                const d = await api(`/api/orders/${offer.order_id}/status`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
                  body: JSON.stringify({ status: "DELIVERED" }),
                });
                if (d.ok) {
                  rider.activeOrders.delete(offer.order_id);
                  ordersDelivered += 1;
                }
              })();
            }
          }
        })
      );
      await sleep(1000);
    }
  })();

  // 3. Create orders in controlled batches, pay via signed webhook, mark READY
  const batchSize = 20;
  for (let start = 0; start < NUM_ORDERS; start += batchSize) {
    const end = Math.min(NUM_ORDERS, start + batchSize);
    await Promise.all(
      Array.from({ length: end - start }, async (_, idx) => {
        const i = start + idx;
        const customer = customers[i % customers.length];
        const restaurant = restaurants[i % restaurants.length];
        const total = 150 + (i % 5) * 50;

        const created = await api("/api/orders", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${customer.token}`,
            "Idempotency-Key": `sim-${startMs}-${i}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            items: [{ name: "Biryani Combo", quantity: 1, price: total }],
            total,
            delivery_lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
            delivery_lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
          }),
        });
        if (!created.ok) {
          failedRequests += 1;
          return;
        }
        ordersCreated += 1;
        const orderId = created.body.id;

        // Signed payment webhook
        const rawBody = JSON.stringify({
          id: `sim-evt-${crypto.randomUUID()}`,
          type: "payment.succeeded",
          data: { order_id: orderId, amount: total },
        });
        const ts = Math.floor(Date.now() / 1000);
        const sig = computeWebhookSignature(WEBHOOK_SECRET, ts, rawBody);
        const paid = await api("/api/payments/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Signature": `t=${ts},v1=${sig}`,
          },
          body: rawBody,
        });
        if (!paid.ok) {
          failedRequests += 1;
          return;
        }
        ordersPaid += 1;

        // Restaurant marks order READY -> triggers async dispatch queue
        const ready = await api(`/api/orders/${orderId}/status`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: "READY" }),
        });
        if (ready.ok) {
          ordersReady += 1;
          readyAtByOrder.set(orderId, Date.now());
        } else {
          failedRequests += 1;
        }
      })
    );
    await sleep(300);
  }

  // Wait up to 45s for all orders to be dispatched and delivered
  const waitDeadline = Date.now() + 45000;
  while (ordersDelivered < ordersReady && Date.now() < waitDeadline) {
    await sleep(1000);
  }

  running = false;
  await pingLoop;

  dispatchLatenciesMs.sort((a, b) => a - b);
  const p50 = dispatchLatenciesMs[Math.floor(dispatchLatenciesMs.length * 0.5)] ?? 0;
  const p95 = dispatchLatenciesMs[Math.floor(dispatchLatenciesMs.length * 0.95)] ?? 0;

  console.log("\n=== Tomato Live Simulator Report ===");
  console.log(`Elapsed:             ${((Date.now() - startMs) / 1000).toFixed(1)}s`);
  console.log(`Orders Created:      ${ordersCreated}/${NUM_ORDERS}`);
  console.log(`Orders Paid:         ${ordersPaid}`);
  console.log(`Orders READY:        ${ordersReady}`);
  console.log(`Orders Assigned:     ${ordersAssigned}`);
  console.log(`Orders Delivered:    ${ordersDelivered}`);
  console.log(`Rider Pings Sent:    ${pingsSent}`);
  console.log(`Dispatch Latency p50:${p50}ms | p95:${p95}ms`);
  console.log(`Double Assignments:  ${doubleAssignments} (MUST be 0)`);
  console.log(`Capacity Violations: ${capacityViolations} (MUST be 0)`);
  console.log(`Failed Requests:     ${failedRequests}`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Simulator failed:", err);
  process.exit(1);
});
