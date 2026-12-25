const API_BASE = window.location.origin;
const CENTER = { lat: 12.9716, lng: 77.5946 };
const STAGES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];

const state = {
  riders: [],
  restaurants: [],
  customers: [],
  order: null,
  lastIdempotencyKey: null,
  activeOffers: [],
  sse: null,
  offerPollTimer: null,
  simMoveTimer: null,
  simProgress: 0,
  simPhase: "to_restaurant",
  map: null,
  markers: {
    restaurant: null,
    dropoff: null,
    riders: new Map(),
    routeLine: null,
  },
};

const el = (id) => document.getElementById(id);

function setBanner(text, kind = "neutral") {
  const banner = el("action-banner");
  banner.textContent = text;
  banner.className = "banner";
  if (kind === "ok") banner.classList.add("is-ok");
  if (kind === "err") banner.classList.add("is-err");
}

function logEvent(tag, message) {
  const container = el("event-log");
  if (container.firstElementChild && container.firstElementChild.textContent.startsWith("Events will appear")) {
    container.textContent = "";
  }
  const row = document.createElement("div");
  row.className = "log-entry";
  const ts = new Date().toLocaleTimeString();
  row.textContent = `[${ts}] [${tag}] ${message}`;
  container.prepend(row);
  while (container.children.length > 60) {
    container.removeChild(container.lastChild);
  }
}

async function apiFetch(path, opts = {}) {
  const res = await fetch(`${API_BASE}${path}`, opts);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function initMap() {
  if (!window.L) {
    el("map").textContent = "Map tiles unavailable offline — live coordinates still update in the log.";
    return;
  }
  state.map = L.map("map").setView([CENTER.lat, CENTER.lng], 14);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(state.map);
}

function updateMapMarkers() {
  if (!state.map || !window.L) return;

  const rest = state.restaurants[0];
  if (rest) {
    const pos = [rest.lat, rest.lng];
    if (!state.markers.restaurant) {
      state.markers.restaurant = L.circleMarker(pos, {
        radius: 9,
        color: "#ffffff",
        weight: 2,
        fillColor: "#e53935",
        fillOpacity: 1,
      })
        .bindTooltip("Restaurant", { permanent: false })
        .addTo(state.map);
    } else {
      state.markers.restaurant.setLatLng(pos);
    }
  }

  if (state.order) {
    const dropPos = [state.order.delivery_lat, state.order.delivery_lng];
    if (!state.markers.dropoff) {
      state.markers.dropoff = L.circleMarker(dropPos, {
        radius: 9,
        color: "#ffffff",
        weight: 2,
        fillColor: "#2563eb",
        fillOpacity: 1,
      })
        .bindTooltip("Customer Dropoff", { permanent: false })
        .addTo(state.map);
    } else {
      state.markers.dropoff.setLatLng(dropPos);
    }

    if (rest) {
      const lineCoords = [
        [rest.lat, rest.lng],
        dropPos,
      ];
      if (!state.markers.routeLine) {
        state.markers.routeLine = L.polyline(lineCoords, {
          color: "#e53935",
          weight: 2,
          dashArray: "6 6",
        }).addTo(state.map);
      } else {
        state.markers.routeLine.setLatLngs(lineCoords);
      }
    }
  }

  for (const r of state.riders) {
    const isAssigned = state.order && state.order.rider_id === r.id;
    const pos = [r.lat, r.lng];
    let marker = state.markers.riders.get(r.id);
    if (!marker) {
      marker = L.circleMarker(pos, {
        radius: isAssigned ? 10 : 6,
        color: "#ffffff",
        weight: 2,
        fillColor: isAssigned ? "#16a34a" : "#64748b",
        fillOpacity: 0.95,
      })
        .bindTooltip(r.shortId, { permanent: false })
        .addTo(state.map);
      state.markers.riders.set(r.id, marker);
    } else {
      marker.setLatLng(pos);
      marker.setStyle({
        radius: isAssigned ? 10 : 6,
        fillColor: isAssigned ? "#16a34a" : "#64748b",
      });
    }
  }
}

function renderRiders() {
  const list = el("riders-list");
  el("fleet-count").textContent = String(state.riders.length);
  list.textContent = "";

  if (state.riders.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No riders seeded yet.";
    list.appendChild(p);
    return;
  }

  for (const r of state.riders) {
    const isAssigned = state.order && state.order.rider_id === r.id;
    const row = document.createElement("div");
    row.className = "row-item";

    const meta = document.createElement("div");
    meta.className = "row-meta";
    const title = document.createElement("strong");
    title.textContent = isAssigned ? `${r.shortId} (ASSIGNED)` : r.shortId;
    const sub = document.createElement("span");
    sub.className = "mono muted";
    sub.textContent = `${r.lat.toFixed(4)}, ${r.lng.toFixed(4)} · cap ${r.capacity}`;
    meta.append(title, sub);

    const pill = document.createElement("span");
    pill.className = isAssigned ? "status-pill pill-ok" : "status-pill pill-neutral";
    pill.textContent = isAssigned ? "Active" : "Online";

    row.append(meta, pill);
    list.appendChild(row);
  }
}

function renderOffers() {
  const list = el("offers-list");
  list.textContent = "";

  if (state.activeOffers.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent =
      state.order && state.order.rider_id
        ? `Assigned to rider ${state.order.rider_id.slice(0, 8)}…`
        : "No active pending offers right now.";
    list.appendChild(p);
    el("btn-race-test").disabled = true;
    return;
  }

  el("btn-race-test").disabled = false;

  for (const offer of state.activeOffers) {
    const row = document.createElement("div");
    row.className = "row-item";

    const meta = document.createElement("div");
    meta.className = "row-meta";
    const title = document.createElement("strong");
    title.textContent = `Rider ${offer.rider.shortId} · ${offer.distance_km} km away`;
    const sub = document.createElement("span");
    sub.className = "mono muted";
    const secsLeft = Math.max(0, Math.round((new Date(offer.expires_at).getTime() - Date.now()) / 1000));
    sub.textContent = `Offer ${offer.offer_id.slice(0, 8)}… · expires in ${secsLeft}s`;
    meta.append(title, sub);

    const actions = document.createElement("div");
    actions.className = "inline-controls";
    const acceptBtn = document.createElement("button");
    acceptBtn.className = "btn btn-success btn-sm";
    acceptBtn.type = "button";
    acceptBtn.textContent = "Accept";
    acceptBtn.addEventListener("click", () => acceptOffer(offer));

    const rejectBtn = document.createElement("button");
    rejectBtn.className = "btn btn-ghost btn-sm";
    rejectBtn.type = "button";
    rejectBtn.textContent = "Reject";
    rejectBtn.addEventListener("click", () => rejectOffer(offer));

    actions.append(acceptBtn, rejectBtn);
    row.append(meta, actions);
    list.appendChild(row);
  }
}

function renderOrderState() {
  const o = state.order;
  el("btn-place-order").disabled = state.restaurants.length === 0 || state.customers.length === 0;
  el("btn-replay-order").disabled = !state.lastIdempotencyKey;

  if (!o) {
    el("active-order-id").textContent = "No active order";
    el("metric-status").textContent = "No order";
    el("metric-eta").textContent = "—";
    el("dispatch-badge").textContent = "NONE";
    return;
  }

  el("active-order-id").textContent = `Order ${o.id}`;
  el("metric-status").textContent = o.status;
  el("metric-eta").textContent =
    o.eta_seconds !== null && o.eta_seconds !== undefined
      ? o.eta_seconds === 0
        ? "0 min"
        : `~${Math.ceil(o.eta_seconds / 60)}m (${o.eta_seconds}s)`
      : "—";

  const dBadge = el("dispatch-badge");
  dBadge.textContent = o.dispatch_status || "NONE";
  dBadge.className =
    o.dispatch_status === "ASSIGNED"
      ? "status-pill pill-ok"
      : o.dispatch_status === "OFFERED" || o.dispatch_status === "SEARCHING"
        ? "status-pill pill-warn"
        : "status-pill pill-neutral";

  const currentIdx = STAGES.indexOf(o.status);
  document.querySelectorAll(".step").forEach((node) => {
    const idx = STAGES.indexOf(node.dataset.stage);
    node.className = "step";
    if (o.status === "CANCELLED") return;
    if (idx < currentIdx) node.classList.add("is-done");
    else if (idx === currentIdx) node.classList.add("is-current");
  });

  el("btn-pay-valid").disabled = o.status !== "PLACED";
  el("btn-pay-forged").disabled = o.status !== "PLACED";
  el("btn-mark-ready").disabled = o.status !== "ACCEPTED";
  el("btn-mark-picked").disabled = !(o.status === "READY" && o.rider_id);
  el("btn-mark-delivered").disabled = o.status !== "PICKED_UP";
  el("btn-mark-illegal").disabled = false;
  el("btn-cancel-order").disabled = !["PLACED", "ACCEPTED", "READY"].includes(o.status);
  el("btn-sim-move").disabled = !(o.rider_id && ["READY", "PICKED_UP"].includes(o.status));
  el("btn-ask-ai").disabled = false;
  updateMapMarkers();
  renderRiders();
}

function connectSSE(orderId, token) {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  const url = `${API_BASE}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`;
  const es = new EventSource(url);
  state.sse = es;

  es.onopen = () => {
    el("metric-sse").textContent = "Live";
    logEvent("SSE", `Connected to /api/orders/${orderId.slice(0, 8)}…/track`);
  };

  es.onerror = () => {
    el("metric-sse").textContent = "Reconnecting";
  };

  for (const eventName of ["snapshot", "status", "dispatch", "location"]) {
    es.addEventListener(eventName, (ev) => {
      const payload = JSON.parse(ev.data);
      logEvent(`SSE:${eventName}`, JSON.stringify(payload));
      if (!state.order || state.order.id !== orderId) return;

      if (payload.status) state.order.status = payload.status;
      if (payload.dispatch_status) state.order.dispatch_status = payload.dispatch_status;
      if (payload.rider_id) state.order.rider_id = payload.rider_id;
      if (payload.eta_seconds !== undefined) state.order.eta_seconds = payload.eta_seconds;

      if (eventName === "location" && payload.rider_id) {
        const rider = state.riders.find((r) => r.id === payload.rider_id);
        if (rider) {
          rider.lat = payload.lat;
          rider.lng = payload.lng;
        }
      }
      renderOrderState();
    });
  }
}

async function refreshHealth() {
  const res = await apiFetch("/health");
  const badge = el("health-badge");
  if (res.ok && res.data?.status === "ok") {
    badge.textContent = res.data.eval_hooks_enabled ? "API Online · Eval Ready" : "API Online (Eval Off)";
    badge.className = res.data.eval_hooks_enabled ? "status-pill pill-ok" : "status-pill pill-warn";
    el("metric-riders").textContent = String(res.data.locations?.online_riders ?? 0);
    el("metric-queue").textContent = `${res.data.dispatch_queue?.queued_jobs ?? 0} queued`;
  } else {
    badge.textContent = "API Offline";
    badge.className = "status-pill pill-err";
  }
}

async function pollOffers() {
  if (!state.order || state.order.status !== "READY" || state.order.rider_id) {
    state.activeOffers = [];
    renderOffers();
    return;
  }

  const found = [];
  await Promise.all(
    state.riders.map(async (rider) => {
      const res = await apiFetch(`/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      if (!res.ok || !Array.isArray(res.data?.offers)) return;
      for (const offer of res.data.offers) {
        if (offer.order_id === state.order.id) {
          found.push({ ...offer, rider });
        }
      }
    })
  );

  state.activeOffers = found;
  renderOffers();
}

function startOfferPolling() {
  stopOfferPolling();
  void pollOffers();
  state.offerPollTimer = setInterval(() => void pollOffers(), 1500);
}

function stopOfferPolling() {
  if (state.offerPollTimer) {
    clearInterval(state.offerPollTimer);
    state.offerPollTimer = null;
  }
}

function stopRiderSim() {
  if (state.simMoveTimer) {
    clearInterval(state.simMoveTimer);
    state.simMoveTimer = null;
    el("btn-sim-move").textContent = "Simulate Rider Movement";
  }
}

async function seedActors() {
  stopRiderSim();
  stopOfferPolling();
  if (state.sse) {
    state.sse.close();
    state.sse = null;
    el("metric-sse").textContent = "Disconnected";
  }

  const res = await apiFetch("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ riders: 6, restaurants: 2, customers: 1, near: CENTER, rider_capacity: 2 }),
  });

  if (!res.ok) {
    setBanner(`Seed failed (${res.status}): ${res.data?.error?.message ?? "check ENABLE_EVAL_HOOKS=true"}`, "err");
    return;
  }

  state.riders = res.data.riders.map((r, i) => {
    const angle = (2 * Math.PI * i) / res.data.riders.length;
    const rad = 0.002 + (i % 3) * 0.0012;
    return {
      ...r,
      shortId: `R${i + 1}-${r.id.slice(0, 4)}`,
      lat: CENTER.lat + Math.sin(angle) * rad,
      lng: CENTER.lng + Math.cos(angle) * rad,
    };
  });
  state.restaurants = res.data.restaurants.map((r, i) => ({
    ...r,
    lat: CENTER.lat + (i === 0 ? 0 : 0.003),
    lng: CENTER.lng + (i === 0 ? 0 : 0.003),
  }));
  state.customers = res.data.customers;
  state.order = null;
  state.activeOffers = [];
  state.lastIdempotencyKey = null;

  // Clear old rider markers
  if (state.map) {
    for (const m of state.markers.riders.values()) state.map.removeLayer(m);
    state.markers.riders.clear();
  }

  setBanner("Seeded 6 online riders, 2 restaurants, and 1 customer! Next: click Place Order.", "ok");
  logEvent("EVAL", "POST /api/eval/actors -> 201 (6 riders, 2 restaurants, 1 customer)");
  renderOrderState();
  renderOffers();
  void refreshHealth();
}

async function placeOrder(reuseKey = false) {
  const rest = state.restaurants[0];
  const cust = state.customers[0];
  if (!rest || !cust) return;

  const key = reuseKey && state.lastIdempotencyKey ? state.lastIdempotencyKey : `ui-${crypto.randomUUID()}`;
  const res = await apiFetch("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
      "Idempotency-Key": key,
    },
    body: JSON.stringify({
      restaurant_id: rest.id,
      items: [{ name: "Hyderabadi Biryani", quantity: 2, price: 250 }],
      total: 500,
      delivery_lat: CENTER.lat + 0.014,
      delivery_lng: CENTER.lng + 0.016,
    }),
  });

  if (!res.ok) {
    setBanner(`Order failed (${res.status}): ${res.data?.error?.message ?? "error"}`, "err");
    return;
  }

  const replayed = res.headers.get("Idempotency-Replayed") === "true";
  state.lastIdempotencyKey = key;
  state.order = res.data;
  state.activeOffers = [];
  el("race-result").textContent = "Wait for a pending rider offer, then fire 5 simultaneous accepts.";

  logEvent("ORDER", `POST /api/orders -> ${res.status} (${replayed ? "IDEMPOTENT REPLAY" : "CREATED"}) id=${res.data.id}`);
  setBanner(
    replayed
      ? `Idempotency verified! Returned SAME order ${res.data.id} (HTTP 200, no duplicate created).`
      : `Order placed (${res.data.status}, total ₹${res.data.total}). Next: enter webhook secret and click Send Signed Payment.`,
    "ok"
  );

  renderOrderState();
  connectSSE(res.data.id, cust.token);
}

async function sendPaymentWebhook(forged = false) {
  if (!state.order) return;
  const enteredSecret = el("webhook-secret").value.trim();
  if (!forged && !enteredSecret) {
    setBanner("Enter your PAYMENT_WEBHOOK_SECRET in the box first to sign the webhook.", "err");
    el("webhook-secret").focus();
    return;
  }

  const secret = forged ? "forged_wrong_secret" : enteredSecret;
  const rawBody = JSON.stringify({
    id: `ui-evt-${crypto.randomUUID()}`,
    type: "payment.succeeded",
    data: { order_id: state.order.id, amount: state.order.total },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = await hmacSha256Hex(secret, `${ts}.${rawBody}`);

  const res = await apiFetch("/api/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": `t=${ts},v1=${sig}`,
    },
    body: rawBody,
  });

  if (forged) {
    logEvent("WEBHOOK", `Forged signature -> HTTP ${res.status} (${res.data?.error?.code ?? "rejected"})`);
    setBanner(`Forged webhook rejected with HTTP ${res.status} (${res.data?.error?.code})!`, res.status === 401 ? "ok" : "err");
    return;
  }

  if (!res.ok) {
    setBanner(`Webhook rejected (${res.status}): ${res.data?.error?.message ?? "invalid secret"}`, "err");
    logEvent("WEBHOOK", `HTTP ${res.status} ${res.data?.error?.code ?? ""}`);
    return;
  }

  state.order.status = res.data.order_status;
  state.order.payment_status = res.data.payment_status;
  logEvent("WEBHOOK", `Verified payment.succeeded -> HTTP 200 (order=${res.data.order_status})`);
  setBanner("Payment verified with HMAC-SHA256! Order moved PLACED → ACCEPTED. Next: Mark READY.", "ok");
  renderOrderState();
}

async function updateStatus(targetStatus, actor = "restaurant") {
  if (!state.order) return;
  let token = state.restaurants[0]?.token;
  if (actor === "rider") {
    token = state.riders.find((r) => r.id === state.order.rider_id)?.token;
  } else if (actor === "customer") {
    token = state.customers[0]?.token;
  }
  if (!token) {
    setBanner("Required actor token not available yet.", "err");
    return;
  }

  const res = await apiFetch(`/api/orders/${state.order.id}/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ status: targetStatus }),
  });

  if (!res.ok) {
    logEvent("STATE", `Transition -> ${targetStatus} rejected: HTTP ${res.status} (${res.data?.error?.code})`);
    setBanner(`Blocked by state machine: HTTP ${res.status} (${res.data?.error?.code}: ${res.data?.error?.message})`, "err");
    return;
  }

  state.order = res.data;
  logEvent("STATE", `Order transitioned -> ${res.data.status} (dispatch=${res.data.dispatch_status})`);

  if (targetStatus === "READY") {
    setBanner("Order is READY — async dispatch worker queued! Watching for rider offer…", "ok");
    startOfferPolling();
  } else if (targetStatus === "PICKED_UP") {
    state.simPhase = "to_dropoff";
    state.simProgress = 0;
    setBanner("Order PICKED_UP! Move the rider on the map or mark DELIVERED.", "ok");
  } else if (targetStatus === "DELIVERED") {
    stopRiderSim();
    stopOfferPolling();
    setBanner("Order DELIVERED! Rider capacity automatically released.", "ok");
  } else if (targetStatus === "CANCELLED") {
    stopRiderSim();
    stopOfferPolling();
    setBanner("Order CANCELLED.", "ok");
  }
  renderOrderState();
  void refreshHealth();
}

async function acceptOffer(offer) {
  const res = await apiFetch(`/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, {
    method: "POST",
    headers: { Authorization: `Bearer ${offer.rider.token}` },
  });

  if (!res.ok) {
    setBanner(`Accept failed (${res.status}): ${res.data?.error?.code ?? ""}`, "err");
    logEvent("DISPATCH", `Accept failed HTTP ${res.status} ${res.data?.error?.code}`);
    return;
  }

  stopOfferPolling();
  state.activeOffers = [];
  state.order.rider_id = offer.rider.id;
  state.order.dispatch_status = "ASSIGNED";
  state.order.eta_seconds = res.data.eta_seconds;
  state.simPhase = "to_restaurant";
  state.simProgress = 0;
  logEvent("DISPATCH", `Rider ${offer.rider.shortId} accepted offer -> ASSIGNED`);
  setBanner(`Rider ${offer.rider.shortId} assigned! Click Simulate Rider Movement or Mark PICKED_UP.`, "ok");
  renderOffers();
  renderOrderState();
}

async function rejectOffer(offer) {
  const res = await apiFetch(`/api/riders/${offer.rider.id}/offers/${offer.offer_id}/reject`, {
    method: "POST",
    headers: { Authorization: `Bearer ${offer.rider.token}` },
  });
  if (res.ok) {
    logEvent("DISPATCH", `Rider ${offer.rider.shortId} rejected -> auto re-dispatching next rider`);
    setBanner(`Offer rejected by ${offer.rider.shortId}. Queue is re-dispatching to the next nearest rider…`, "ok");
    void pollOffers();
  }
}

async function runParallelRace() {
  const offer = state.activeOffers[0];
  if (!offer) return;
  el("race-result").textContent = "Firing 5 simultaneous accept requests…";

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      apiFetch(`/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${offer.rider.token}` },
      })
    )
  );

  const wins = results.filter((r) => r.status === 200).length;
  const conflicts = results.filter((r) => r.status === 409).length;
  const summary = results.map((r) => `HTTP ${r.status}`).join(" | ");

  el("race-result").textContent = `${wins} WINNER (200), ${conflicts} REJECTED (409)  →  [ ${summary} ]`;
  logEvent("RACE", `5× parallel accept: ${wins} win (200), ${conflicts} conflict (409)`);

  if (wins === 1 && conflicts === 4) {
    stopOfferPolling();
    state.activeOffers = [];
    state.order.rider_id = offer.rider.id;
    state.order.dispatch_status = "ASSIGNED";
    setBanner("Concurrency proof PASSED: strictly 1 winner (200) and 4 rejected (409) — zero double assignment!", "ok");
    renderOffers();
    renderOrderState();
  }
}

function toggleRiderSim() {
  if (state.simMoveTimer) {
    stopRiderSim();
    return;
  }
  if (!state.order || !state.order.rider_id) return;
  const rider = state.riders.find((r) => r.id === state.order.rider_id);
  const rest = state.restaurants[0];
  if (!rider || !rest) return;

  el("btn-sim-move").textContent = "Stop Simulation";

  const tick = async () => {
    if (!state.order || !["READY", "PICKED_UP"].includes(state.order.status)) {
      stopRiderSim();
      return;
    }

    const target =
      state.order.status === "PICKED_UP"
        ? { lat: state.order.delivery_lat, lng: state.order.delivery_lng }
        : { lat: rest.lat, lng: rest.lng };

    rider.lat += (target.lat - rider.lat) * 0.25;
    rider.lng += (target.lng - rider.lng) * 0.25;

    const res = await apiFetch(`/api/riders/${rider.id}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({
        lat: rider.lat,
        lng: rider.lng,
        speed_mps: 7.5,
      }),
    });

    if (res.ok) {
      updateMapMarkers();
      renderRiders();
    }
  };

  void tick();
  state.simMoveTimer = setInterval(() => void tick(), 2000);
}

async function askSupport(e) {
  e.preventDefault();
  if (!state.order || !state.customers[0]) return;
  const question = el("support-question").value.trim();
  if (!question) return;

  const output = el("support-output");
  output.textContent = "Running grounded tool calls against live database…";

  const res = await apiFetch("/api/support/ask", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${state.customers[0].token}`,
    },
    body: JSON.stringify({ order_id: state.order.id, question }),
  });

  if (!res.ok) {
    output.textContent = `Support error (${res.status}): ${res.data?.error?.message ?? "error"}`;
    return;
  }

  output.textContent = "";
  const answerP = document.createElement("p");
  answerP.style.margin = "0";
  answerP.textContent = res.data.answer;

  const meta = document.createElement("div");
  meta.className = "tool-chips";

  const statusTag = document.createElement("span");
  statusTag.className = "tool-tag";
  statusTag.textContent = `grounded_status=${res.data.grounded_status}`;
  meta.appendChild(statusTag);

  for (const tc of res.data.tool_calls ?? []) {
    const tag = document.createElement("span");
    tag.className = "tool-tag";
    tag.textContent = `tool:${tc.tool}`;
    meta.appendChild(tag);
  }

  output.append(answerP, meta);

  const dBadge = el("delay-badge");
  const cat = res.data.delay_classification?.category ?? "ON_TRACK";
  dBadge.textContent = cat;
  dBadge.className = res.data.delay_classification?.is_delayed
    ? "status-pill pill-warn"
    : "status-pill pill-ok";

  logEvent("AI", `Grounded answer (${res.data.provider}) status=${res.data.grounded_status} delay=${cat}`);
}

function initThemeToggle() {
  const saved = localStorage.getItem("tomato-theme");
  if (saved === "light" || saved === "dark") {
    document.documentElement.dataset.theme = saved;
  }
  el("theme-toggle").addEventListener("click", () => {
    const curr = document.documentElement.dataset.theme;
    const next = curr === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("tomato-theme", next);
  });
}

// Wire events
initThemeToggle();
initMap();
void refreshHealth();
setInterval(() => void refreshHealth(), 5000);

el("btn-seed").addEventListener("click", () => void seedActors());
el("btn-place-order").addEventListener("click", () => void placeOrder(false));
el("btn-replay-order").addEventListener("click", () => void placeOrder(true));
el("btn-pay-valid").addEventListener("click", () => void sendPaymentWebhook(false));
el("btn-pay-forged").addEventListener("click", () => void sendPaymentWebhook(true));
el("btn-mark-ready").addEventListener("click", () => void updateStatus("READY", "restaurant"));
el("btn-mark-picked").addEventListener("click", () => void updateStatus("PICKED_UP", "rider"));
el("btn-mark-delivered").addEventListener("click", () => void updateStatus("DELIVERED", "rider"));
el("btn-mark-illegal").addEventListener("click", () => void updateStatus("DELIVERED", "restaurant"));
el("btn-cancel-order").addEventListener("click", () => void updateStatus("CANCELLED", "restaurant"));
el("btn-race-test").addEventListener("click", () => void runParallelRace());
el("btn-sim-move").addEventListener("click", () => toggleRiderSim());
el("support-form").addEventListener("submit", (e) => void askSupport(e));
el("btn-clear-log").addEventListener("click", () => {
  el("event-log").textContent = "";
});
document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    el("support-question").value = chip.dataset.q;
  });
});
