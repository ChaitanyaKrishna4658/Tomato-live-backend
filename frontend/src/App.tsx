import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bike,
  CheckCircle2,
  Clock,
  CopyCheck,
  ExternalLink,
  Flame,
  KeyRound,
  Moon,
  PackageCheck,
  Play,
  Radio,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Users,
} from "lucide-react";
import { apiCall, DEFAULT_API_BASE, signWebhookHmac } from "./lib/api";
import { LiveMap } from "./components/LiveMap";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { RaceVisualizer } from "./components/RaceVisualizer";
import { SupportCopilot } from "./components/SupportCopilot";
import { ProjectFlowChart } from "./components/ProjectFlowChart";
import type {
  CustomerActor,
  EtaPoint,
  HealthData,
  LogItem,
  OfferData,
  OrderData,
  PingLatencyPoint,
  RaceLaneResult,
  RestaurantActor,
  RiderActor,
  SupportMessage,
} from "./types";

const CENTER = { lat: 12.9716, lng: 77.5946 };
const STAGES: OrderData["status"][] = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];

function nowLabel() {
  return new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function App() {
  const [apiBase, setApiBase] = useState(DEFAULT_API_BASE);
  const [isDark, setIsDark] = useState(() => {
    const saved = localStorage.getItem("tomato-mc-theme");
    if (saved) return saved === "dark";
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  });

  const [health, setHealth] = useState<HealthData | null>(null);
  const [riders, setRiders] = useState<RiderActor[]>([]);
  const [restaurants, setRestaurants] = useState<RestaurantActor[]>([]);
  const [customers, setCustomers] = useState<CustomerActor[]>([]);
  const [order, setOrder] = useState<OrderData | null>(null);
  const [lastIdemKey, setLastIdemKey] = useState<string | null>(null);
  const [webhookSecret, setWebhookSecret] = useState("");
  const [offers, setOffers] = useState<OfferData[]>([]);
  const [raceResults, setRaceResults] = useState<RaceLaneResult[]>([]);
  const [raceRunning, setRaceRunning] = useState(false);
  const [sseState, setSseState] = useState<"Offline" | "Live" | "Reconnecting">("Offline");
  const [simulating, setSimulating] = useState(false);
  const [trail, setTrail] = useState<Array<[number, number]>>([]);
  const [etaHistory, setEtaHistory] = useState<EtaPoint[]>([]);
  const [pingLatencies, setPingLatencies] = useState<PingLatencyPoint[]>([]);
  const [banner, setBanner] = useState<{ text: string; kind: "info" | "ok" | "err" }>({
    text: "Click 'Seed 8 Riders' to initialize a live fleet on your connected backend.",
    kind: "info",
  });
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [supportMsgs, setSupportMsgs] = useState<SupportMessage[]>([]);
  const [supportLoading, setSupportLoading] = useState(false);
  const [delayCategory, setDelayCategory] = useState("ON_TRACK");
  const [isDelayed, setIsDelayed] = useState(false);

  const sseRef = useRef<EventSource | null>(null);
  const offerTimerRef = useRef<number | null>(null);
  const simTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const pingCountRef = useRef(0);
  const orderRef = useRef<OrderData | null>(null);
  const ridersRef = useRef<RiderActor[]>([]);
  const restaurantsRef = useRef<RestaurantActor[]>([]);

  orderRef.current = order;
  ridersRef.current = riders;
  restaurantsRef.current = restaurants;

  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? "dark" : "light";
    localStorage.setItem("tomato-mc-theme", isDark ? "dark" : "light");
  }, [isDark]);

  const pushLog = useCallback((tag: string, message: string, kind: LogItem["kind"] = "info") => {
    setLogs((prev) => [
      { id: crypto.randomUUID(), time: nowLabel(), tag, message, kind },
      ...prev.slice(0, 59),
    ]);
  }, []);

  const pushEta = useCallback((etaSeconds: number | null | undefined) => {
    if (etaSeconds === null || etaSeconds === undefined) return;
    setEtaHistory((prev) => [...prev.slice(-19), { time: nowLabel(), etaSeconds }]);
  }, []);

  const stopOfferPoll = useCallback(() => {
    if (offerTimerRef.current !== null) {
      window.clearInterval(offerTimerRef.current);
      offerTimerRef.current = null;
    }
  }, []);

  const stopSim = useCallback(() => {
    if (simTimerRef.current !== null) {
      window.clearInterval(simTimerRef.current);
      simTimerRef.current = null;
    }
    setSimulating(false);
  }, []);

  const closeSse = useCallback(() => {
    if (sseRef.current) {
      sseRef.current.close();
      sseRef.current = null;
    }
    setSseState("Offline");
  }, []);

  const stopHeartbeat = useCallback(() => {
    if (heartbeatTimerRef.current !== null) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }, []);

  const startHeartbeat = useCallback(() => {
    stopHeartbeat();
    // Keep idle demo riders online (prevents M3 60s silent offline timeout mid-demo)
    heartbeatTimerRef.current = window.setInterval(() => {
      const currRiders = ridersRef.current;
      const assignedId = orderRef.current?.rider_id;
      for (const r of currRiders) {
        if (r.id === assignedId) continue;
        void apiCall(apiBase, `/api/riders/${r.id}/location`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_mps: 0 }),
        });
      }
    }, 20000);
  }, [apiBase, stopHeartbeat]);

  useEffect(() => {
    return () => {
      stopOfferPoll();
      stopSim();
      stopHeartbeat();
      closeSse();
    };
  }, [stopOfferPoll, stopSim, stopHeartbeat, closeSse]);

  const refreshHealth = useCallback(async () => {
    const res = await apiCall<HealthData>(apiBase, "/health");
    if (res.ok && res.data?.status === "ok") {
      setHealth(res.data);
    } else {
      setHealth(null);
    }
  }, [apiBase]);

  useEffect(() => {
    void refreshHealth();
    const id = window.setInterval(() => void refreshHealth(), 5000);
    return () => window.clearInterval(id);
  }, [refreshHealth]);

  const connectSse = useCallback(
    (orderId: string, token: string) => {
      closeSse();
      const url = `${apiBase.replace(/\/+$/, "")}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`;
      const es = new EventSource(url);
      sseRef.current = es;

      es.onopen = () => {
        setSseState("Live");
        pushLog("SSE", `Subscribed to /api/orders/${orderId.slice(0, 8)}…/track`, "ok");
      };
      es.onerror = () => setSseState("Reconnecting");

      for (const evName of ["snapshot", "status", "dispatch", "location"]) {
        es.addEventListener(evName, (ev: MessageEvent) => {
          const payload = JSON.parse(ev.data);
          pushLog(`SSE:${evName}`, JSON.stringify(payload), evName === "location" ? "ok" : "info");
          if (orderRef.current?.id !== orderId) return;

          setOrder((prev) =>
            prev
              ? {
                  ...prev,
                  ...(payload.status ? { status: payload.status } : {}),
                  ...(payload.dispatch_status ? { dispatch_status: payload.dispatch_status } : {}),
                  ...(payload.rider_id ? { rider_id: payload.rider_id } : {}),
                  ...(payload.eta_seconds !== undefined ? { eta_seconds: payload.eta_seconds } : {}),
                }
              : prev
          );

          if (payload.eta_seconds !== undefined) pushEta(payload.eta_seconds);

          if (evName === "dispatch" && payload.dispatch_status === "OFFERED") {
            void pollOffers(orderId);
          }

          if (evName === "location" && payload.rider_id) {
            setRiders((prev) =>
              prev.map((r) =>
                r.id === payload.rider_id ? { ...r, lat: payload.lat, lng: payload.lng } : r
              )
            );
            setTrail((prev) => [...prev.slice(-40), [payload.lat, payload.lng]]);
          }
        });
      }
    },
    [apiBase, closeSse, pushEta, pushLog]
  );

  const pollOffers = useCallback(async (overrideOrderId?: string) => {
    const currOrder = orderRef.current;
    const targetOrderId = overrideOrderId ?? (currOrder?.status === "READY" && !currOrder.rider_id ? currOrder.id : null);
    const currRiders = ridersRef.current;
    if (!targetOrderId) {
      setOffers([]);
      return;
    }

    const found: OfferData[] = [];
    await Promise.all(
      currRiders.map(async (rider) => {
        const res = await apiCall<{ offers: Omit<OfferData, "rider">[] }>(
          apiBase,
          `/api/riders/${rider.id}/offers`,
          { headers: { Authorization: `Bearer ${rider.token}` } }
        );
        if (!res.ok || !Array.isArray(res.data?.offers)) return;
        for (const o of res.data.offers) {
          if (o.order_id === targetOrderId) {
            found.push({ ...o, rider });
          }
        }
      })
    );
    setOffers(found);
  }, [apiBase]);

  const startOfferPoll = useCallback((orderId?: string) => {
    stopOfferPoll();
    void pollOffers(orderId);
    offerTimerRef.current = window.setInterval(() => void pollOffers(orderId), 750);
  }, [pollOffers, stopOfferPoll]);

  const handleSeed = async () => {
    stopSim();
    stopOfferPoll();
    closeSse();

    const res = await apiCall(apiBase, "/api/eval/actors", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ riders: 8, restaurants: 2, customers: 1, near: CENTER, rider_capacity: 2 }),
    });

    if (!res.ok) {
      setBanner({
        text: `Seed failed (${res.status}): ${res.data?.error?.message ?? "Ensure ENABLE_EVAL_HOOKS=true"}`,
        kind: "err",
      });
      pushLog("EVAL", `POST /api/eval/actors failed: HTTP ${res.status}`, "err");
      return;
    }

    const newRiders: RiderActor[] = res.data.riders.map((r: any, i: number) => {
      const angle = (2 * Math.PI * i) / res.data.riders.length;
      const rad = 0.002 + (i % 3) * 0.0014;
      return {
        ...r,
        shortId: `R${i + 1}-${r.id.slice(0, 4)}`,
        lat: CENTER.lat + Math.sin(angle) * rad,
        lng: CENTER.lng + Math.cos(angle) * rad,
      };
    });
    const newRestaurants: RestaurantActor[] = res.data.restaurants.map((r: any, i: number) => ({
      ...r,
      name: i === 0 ? "Tomato Spice Kitchen" : `Kitchen #${i + 1}`,
      lat: CENTER.lat + (i === 0 ? 0 : 0.004),
      lng: CENTER.lng + (i === 0 ? 0 : 0.004),
    }));

    setRiders(newRiders);
    setRestaurants(newRestaurants);
    setCustomers(res.data.customers);
    setOrder(null);
    setOffers([]);
    setLastIdemKey(null);
    setRaceResults([]);
    setTrail([]);
    setEtaHistory([]);
    setPingLatencies([]);
    setSupportMsgs([]);
    setDelayCategory("ON_TRACK");
    setIsDelayed(false);
    setBanner({
      text: `Fleet online! Seeded 8 riders, 2 restaurants, and 1 customer (${res.latencyMs}ms). Next: Place Order.`,
      kind: "ok",
    });
    pushLog("EVAL", `Seeded 8 riders, 2 restaurants, 1 customer in ${res.latencyMs}ms`, "ok");
    startHeartbeat();
    void refreshHealth();
  };

  const handlePlaceOrder = async (reuseKey = false) => {
    const rest = restaurants[0];
    const cust = customers[0];
    if (!rest || !cust) return;

    const key = reuseKey && lastIdemKey ? lastIdemKey : `mc-${crypto.randomUUID()}`;
    const res = await apiCall<OrderData>(apiBase, "/api/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cust.token}`,
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: "Wood-Fired Margherita", quantity: 2, price: 250 }],
        total: 500,
        delivery_lat: CENTER.lat + 0.015,
        delivery_lng: CENTER.lng + 0.017,
      }),
    });

    if (!res.ok) {
      setBanner({ text: `Order failed (${res.status}): ${res.data?.error?.message}`, kind: "err" });
      return;
    }

    const replayed = res.headers.get("Idempotency-Replayed") === "true" || res.status === 200;
    setLastIdemKey(key);
    setOrder(res.data);
    setRaceResults([]);
    setTrail([]);
    pushEta(res.data.eta_seconds);
    pushLog(
      "ORDER",
      `POST /api/orders -> HTTP ${res.status} (${replayed ? "IDEMPOTENT REPLAY" : "CREATED"}, ${res.latencyMs}ms)`,
      "ok"
    );
    setBanner({
      text: replayed
        ? `Idempotency verified! Replayed same order ${res.data.id} (HTTP 200, zero duplicates).`
        : `Order PLACED (₹${res.data.total}). Enter webhook secret and click Send Signed Payment.`,
      kind: "ok",
    });
    connectSse(res.data.id, cust.token);
  };

  const handleWebhook = async (forged: boolean) => {
    if (!order) return;
    if (!forged && !webhookSecret.trim()) {
      setBanner({ text: "Enter your PAYMENT_WEBHOOK_SECRET (e.g. whsec_aiopen_r2_test) first.", kind: "err" });
      return;
    }

    const secret = forged ? "forged_bad_secret" : webhookSecret.trim();
    const rawBody = JSON.stringify({
      id: `mc-evt-${crypto.randomUUID()}`,
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signWebhookHmac(secret, ts, rawBody);

    const res = await apiCall(apiBase, "/api/payments/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": `t=${ts},v1=${sig}`,
      },
      body: rawBody,
    });

    if (forged) {
      pushLog("WEBHOOK", `Forged HMAC -> HTTP ${res.status} (${res.data?.error?.code})`, res.status === 401 ? "ok" : "err");
      setBanner({
        text: `Security check PASSED: Forged webhook rejected with HTTP ${res.status} (${res.data?.error?.code}).`,
        kind: res.status === 401 ? "ok" : "err",
      });
      return;
    }

    if (!res.ok) {
      pushLog("WEBHOOK", `HTTP ${res.status}: ${res.data?.error?.message}`, "err");
      setBanner({ text: `Webhook failed (${res.status}): ${res.data?.error?.message}`, kind: "err" });
      return;
    }

    setOrder((prev) =>
      prev ? { ...prev, status: res.data.order_status, payment_status: res.data.payment_status } : prev
    );
    pushLog("WEBHOOK", `Signed payment.succeeded verified -> HTTP 200 (${res.latencyMs}ms)`, "ok");
    setBanner({
      text: "Payment signature verified! Order moved PLACED → ACCEPTED. Next: click Mark READY.",
      kind: "ok",
    });
  };

  const handleTransition = async (target: OrderData["status"], actor: "restaurant" | "rider") => {
    if (!order) return;
    const token =
      actor === "restaurant"
        ? restaurants[0]?.token
        : riders.find((r) => r.id === order.rider_id)?.token;
    if (!token) {
      setBanner({ text: "Required actor token not ready.", kind: "err" });
      return;
    }

    const res = await apiCall<OrderData>(apiBase, `/api/orders/${order.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status: target }),
    });

    if (!res.ok) {
      pushLog("STATE", `${order.status} → ${target} rejected: HTTP ${res.status} (${res.data?.error?.code})`, "warn");
      setBanner({
        text: `State machine guard PASSED: HTTP ${res.status} (${res.data?.error?.code})`,
        kind: "err",
      });
      return;
    }

    setOrder(res.data);
    pushEta(res.data.eta_seconds);
    pushLog("STATE", `Order → ${res.data.status} (dispatch=${res.data.dispatch_status}, ${res.latencyMs}ms)`, "ok");

    if (target === "READY") {
      setBanner({ text: "Order READY — async dispatch worker queued! Waiting for offer…", kind: "ok" });
      startOfferPoll(res.data.id);
    } else if (target === "PICKED_UP") {
      setBanner({ text: "Order PICKED_UP! Watch the rider head toward the customer dropoff.", kind: "ok" });
    } else if (target === "DELIVERED" || target === "CANCELLED") {
      stopSim();
      stopOfferPoll();
      setBanner({ text: `Order ${target}! Rider capacity released.`, kind: "ok" });
    }
    void refreshHealth();
  };

  const handleAcceptOffer = async (offer: OfferData) => {
    const res = await apiCall(apiBase, `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, {
      method: "POST",
      headers: { Authorization: `Bearer ${offer.rider.token}` },
    });
    if (!res.ok) {
      pushLog("DISPATCH", `Accept rejected: HTTP ${res.status} (${res.data?.error?.code})`, "warn");
      setBanner({ text: `Accept rejected (${res.status}): ${res.data?.error?.code}`, kind: "err" });
      return;
    }
    stopOfferPoll();
    setOffers([]);
    setOrder((prev) =>
      prev
        ? {
            ...prev,
            rider_id: offer.rider.id,
            dispatch_status: "ASSIGNED",
            eta_seconds: res.data.eta_seconds,
          }
        : prev
    );
    setTrail([[offer.rider.lat, offer.rider.lng]]);
    pushEta(res.data.eta_seconds);
    pushLog("DISPATCH", `Rider ${offer.rider.shortId} accepted offer (${res.latencyMs}ms)`, "ok");
    setBanner({ text: `Rider ${offer.rider.shortId} assigned! Click 'Simulate Live Ride' on the map.`, kind: "ok" });
  };

  const handleRejectOffer = async (offer: OfferData) => {
    const res = await apiCall(apiBase, `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/reject`, {
      method: "POST",
      headers: { Authorization: `Bearer ${offer.rider.token}` },
    });
    if (res.ok) {
      pushLog("DISPATCH", `Rider ${offer.rider.shortId} rejected — re-dispatching next rider`, "warn");
      setBanner({ text: `Offer rejected. Dispatch queue is offering the next nearest rider…`, kind: "info" });
      void pollOffers();
    }
  };

  const handleRaceTest = async () => {
    const offer = offers[0];
    if (!offer) return;
    setRaceRunning(true);
    setRaceResults([]);

    const responses = await Promise.all(
      Array.from({ length: 5 }, async (_, idx) => {
        const res = await apiCall(
          apiBase,
          `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`,
          { method: "POST", headers: { Authorization: `Bearer ${offer.rider.token}` } }
        );
        return {
          lane: idx + 1,
          status: res.status,
          code: res.ok ? "ASSIGNED" : (res.data?.error?.code ?? "CONFLICT"),
          latencyMs: res.latencyMs,
          won: res.status === 200,
        };
      })
    );

    setRaceResults(responses);
    setRaceRunning(false);
    const wins = responses.filter((r) => r.won).length;
    const conflicts = responses.filter((r) => r.status === 409).length;
    pushLog("RACE", `5× parallel accept: ${wins} win (200), ${conflicts} conflict (409)`, wins === 1 ? "ok" : "err");

    if (wins === 1) {
      stopOfferPoll();
      setOffers([]);
      setOrder((prev) => (prev ? { ...prev, rider_id: offer.rider.id, dispatch_status: "ASSIGNED" } : prev));
      setTrail([[offer.rider.lat, offer.rider.lng]]);
      setBanner({
        text: `Zero double-assignment proven! Strictly 1 winner (200) and ${conflicts} blocked (409).`,
        kind: "ok",
      });
    }
  };

  const handleToggleSim = () => {
    if (simulating) {
      stopSim();
      return;
    }
    const curr = orderRef.current;
    if (!curr?.rider_id) return;
    setSimulating(true);

    const tick = async () => {
      const liveOrder = orderRef.current;
      const rest = restaurantsRef.current[0];
      if (!liveOrder?.rider_id || !rest || !["READY", "PICKED_UP"].includes(liveOrder.status)) {
        stopSim();
        return;
      }
      const rider = ridersRef.current.find((r) => r.id === liveOrder.rider_id);
      if (!rider) return;

      const target =
        liveOrder.status === "PICKED_UP"
          ? { lat: liveOrder.delivery_lat, lng: liveOrder.delivery_lng }
          : { lat: rest.lat, lng: rest.lng };

      const dLat = target.lat - rider.lat;
      const dLng = target.lng - rider.lng;
      const distDeg = Math.hypot(dLat, dLng);

      // Step smoothly toward target (snap cleanly when close so simulation reaches exact pin)
      const stepFactor = distDeg < 0.0012 ? 1 : 0.28;
      const nextLat = rider.lat + dLat * stepFactor;
      const nextLng = rider.lng + dLng * stepFactor;

      const res = await apiCall(apiBase, `/api/riders/${rider.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ lat: nextLat, lng: nextLng, speed_mps: 7.5 }),
      });

      if (res.ok) {
        pingCountRef.current += 1;
        setPingLatencies((prev) => [...prev.slice(-14), { tick: `#${pingCountRef.current}`, ms: res.latencyMs }]);
        setRiders((prev) => prev.map((r) => (r.id === rider.id ? { ...r, lat: nextLat, lng: nextLng } : r)));
        setTrail((prev) => [...prev.slice(-40), [nextLat, nextLng]]);
      }

      // Auto-advance simulated rider when arriving at restaurant (PICKED_UP) or dropoff (DELIVERED)
      const remainingDeg = Math.hypot(target.lat - nextLat, target.lng - nextLng);
      if (remainingDeg < 0.0002) {
        if (liveOrder.status === "READY") {
          const picked = await apiCall<OrderData>(apiBase, `/api/orders/${liveOrder.id}/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ status: "PICKED_UP" }),
          });
          if (picked.ok) {
            setOrder(picked.data);
            pushEta(picked.data.eta_seconds);
            pushLog("STATE", `Rider arrived at restaurant → auto PICKED_UP (${picked.latencyMs}ms)`, "ok");
            setBanner({ text: "Rider picked up the food! Now heading to customer dropoff…", kind: "ok" });
          }
        } else if (liveOrder.status === "PICKED_UP") {
          const done = await apiCall<OrderData>(apiBase, `/api/orders/${liveOrder.id}/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ status: "DELIVERED" }),
          });
          if (done.ok) {
            setOrder(done.data);
            pushEta(0);
            stopSim();
            pushLog("STATE", `Rider arrived at dropoff → auto DELIVERED (${done.latencyMs}ms)`, "ok");
            setBanner({ text: "Rider arrived and delivered the order! Capacity released.", kind: "ok" });
            void refreshHealth();
          }
        }
      }
    };

    void tick();
    simTimerRef.current = window.setInterval(() => void tick(), 2000);
  };

  const handleAskSupport = async (question: string) => {
    if (!order || !customers[0]) return;
    setSupportLoading(true);
    setSupportMsgs((prev) => [...prev, { id: crypto.randomUUID(), role: "user", text: question }]);

    const res = await apiCall(apiBase, "/api/support/ask", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customers[0].token}`,
      },
      body: JSON.stringify({ order_id: order.id, question }),
    });

    setSupportLoading(false);
    if (!res.ok) {
      setSupportMsgs((prev) => [
        ...prev,
        { id: crypto.randomUUID(), role: "assistant", text: `Error (${res.status}): ${res.data?.error?.message}` },
      ]);
      return;
    }

    const cat = res.data.delay_classification?.category ?? "ON_TRACK";
    const delayed = Boolean(res.data.delay_classification?.is_delayed);
    setDelayCategory(cat);
    setIsDelayed(delayed);
    setSupportMsgs((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        role: "assistant",
        text: res.data.answer,
        status: res.data.grounded_status,
        delayCategory: cat,
        isDelayed: delayed,
        provider: res.data.provider,
        tools: (res.data.tool_calls ?? []).map((t: any) => t.tool),
      },
    ]);
    pushLog("AI", `Grounded answer (${res.data.grounded_status}, delay=${cat})`, "ok");
  };

  const currentStageIdx = order ? STAGES.indexOf(order.status) : -1;

  return (
    <div className="min-h-screen pb-10 hero-glow">
      {/* Sticky Command Header */}
      <header className="sticky top-0 z-[1000] backdrop-blur-md border-b border-[var(--border-subtle)] bg-[var(--bg-card)]/90">
        <div className="max-w-[1400px] mx-auto px-4 md:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-red-500 to-rose-700 flex items-center justify-center shadow-lg shadow-red-600/30">
              <Flame className="w-5 h-5 text-white" aria-hidden="true" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-extrabold tracking-tight">Tomato Live</h1>
                <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-red-500/15 text-red-500 border border-red-500/30">
                  Mission Control
                </span>
              </div>
              <p className="text-[11px] text-muted">Real-Time Order Dispatch · Concurrency · Live Telemetry</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="url"
              aria-label="Backend API base URL"
              value={apiBase}
              onChange={(e) => setApiBase(e.target.value)}
              className="w-56 lg:w-72 px-2.5 py-1.5 rounded-lg text-[11px] font-mono mission-inset"
            />
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${
                health
                  ? health.eval_hooks_enabled
                    ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
                    : "bg-amber-500/15 text-amber-400 border-amber-500/40"
                  : "bg-red-500/15 text-red-400 border-red-500/40"
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${health ? "bg-emerald-400 animate-pulse" : "bg-red-400"}`}
                aria-hidden="true"
              />
              {health ? (health.eval_hooks_enabled ? "API Online" : "Eval Disabled") : "Offline"}
            </span>
            <a
              href={`${apiBase.replace(/\/+$/, "")}/docs`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold mission-inset hover:border-red-500/50 transition"
            >
              Docs
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              aria-label="Toggle light or dark theme"
              className="p-2 rounded-lg mission-inset hover:border-red-500/50 transition cursor-pointer"
            >
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1400px] mx-auto px-4 md:px-6 pt-5 flex flex-col gap-5">
        {/* KPI Bento Row */}
        <section className="grid grid-cols-2 lg:grid-cols-5 gap-3" aria-label="Live KPIs">
          <div className="mission-card p-4 flex items-center justify-between">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted font-semibold">Order Stage</p>
              <p className="text-lg font-extrabold mt-0.5">{order?.status ?? "IDLE"}</p>
            </div>
            <PackageCheck className="w-5 h-5 text-red-500" aria-hidden="true" />
          </div>
          <div className="mission-card p-4 flex items-center justify-between">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted font-semibold">Live ETA</p>
              <p className="text-lg font-extrabold font-mono mt-0.5">
                {order?.eta_seconds !== null && order?.eta_seconds !== undefined
                  ? `${Math.ceil(order.eta_seconds / 60)}m ${order.eta_seconds % 60}s`
                  : "—"}
              </p>
            </div>
            <Clock className="w-5 h-5 text-amber-500" aria-hidden="true" />
          </div>
          <div className="mission-card p-4 flex items-center justify-between">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted font-semibold">Online Fleet</p>
              <p className="text-lg font-extrabold font-mono mt-0.5">
                {health?.locations.online_riders ?? riders.length}
              </p>
            </div>
            <Users className="w-5 h-5 text-emerald-500" aria-hidden="true" />
          </div>
          <div className="mission-card p-4 flex items-center justify-between">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted font-semibold">Queue Jobs</p>
              <p className="text-lg font-extrabold font-mono mt-0.5">
                {health?.dispatch_queue.queued_jobs ?? 0}{" "}
                <span className="text-xs text-muted font-normal">
                  ({health?.dispatch_queue.avg_latency_ms ?? 0}ms)
                </span>
              </p>
            </div>
            <Bike className="w-5 h-5 text-blue-500" aria-hidden="true" />
          </div>
          <div className="mission-card p-4 flex items-center justify-between col-span-2 lg:col-span-1">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted font-semibold">SSE Stream</p>
              <p className="text-lg font-extrabold mt-0.5">{sseState}</p>
            </div>
            <Radio
              className={`w-5 h-5 ${sseState === "Live" ? "text-emerald-500 animate-pulse" : "text-slate-500"}`}
              aria-hidden="true"
            />
          </div>
        </section>

        {/* Compact Sticky-Style Action Pipeline Bar */}
        <section className="mission-card p-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-red-500" aria-hidden="true" />
              <h2 className="text-sm font-bold tracking-tight">Live Demo Pipeline</h2>
              <span className="text-[11px] font-mono text-muted">
                {order ? `· ${order.id.slice(0, 8)}…` : "· Click step 1 to start"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {STAGES.map((stage, i) => {
                const done = currentStageIdx > i;
                const current = currentStageIdx === i;
                return (
                  <span
                    key={stage}
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide border transition ${
                      done
                        ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
                        : current
                          ? "bg-red-500/15 text-red-400 border-red-500/60"
                          : "mission-inset text-muted"
                    }`}
                  >
                    {done ? `✓ ${stage}` : stage}
                  </span>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSeed()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-500 transition cursor-pointer shadow-sm shadow-red-600/25"
            >
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
              1. Seed 8 Riders
            </button>
            <button
              type="button"
              disabled={!restaurants.length || !customers.length}
              onClick={() => void handlePlaceOrder(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold mission-inset hover:border-red-500/60 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <PackageCheck className="w-3.5 h-3.5" aria-hidden="true" />
              2. Place Order
            </button>
            <button
              type="button"
              disabled={!lastIdemKey}
              onClick={() => void handlePlaceOrder(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold mission-inset hover:border-emerald-500/60 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <CopyCheck className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
              Replay Key
            </button>

            <div className="flex items-center gap-1.5 mission-inset px-2 py-1 rounded-lg">
              <KeyRound className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />
              <label htmlFor="mc-secret" className="sr-only">
                Webhook Secret
              </label>
              <input
                id="mc-secret"
                type="password"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder="whsec_aiopen_r2_test"
                autoComplete="off"
                className="w-40 bg-transparent text-xs font-mono focus:outline-none"
              />
            </div>

            <button
              type="button"
              disabled={order?.status !== "PLACED"}
              onClick={() => void handleWebhook(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-500 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
              3. Pay
            </button>
            <button
              type="button"
              disabled={order?.status !== "PLACED"}
              onClick={() => void handleWebhook(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-red-500/50 text-red-500 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
              Forged (401)
            </button>
            <button
              type="button"
              disabled={order?.status !== "ACCEPTED"}
              onClick={() => void handleTransition("READY", "restaurant")}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-500 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              4. READY
            </button>
            <button
              type="button"
              disabled={!(order?.status === "READY" && order?.rider_id)}
              onClick={() => void handleTransition("PICKED_UP", "rider")}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold mission-inset hover:border-blue-500/60 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              5. PICKED_UP
            </button>
            <button
              type="button"
              disabled={order?.status !== "PICKED_UP"}
              onClick={() => void handleTransition("DELIVERED", "rider")}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-500 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              6. DELIVERED
            </button>
            <button
              type="button"
              disabled={!order}
              onClick={() => void handleTransition("DELIVERED", "restaurant")}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-red-500/50 text-red-500 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Illegal (409)
            </button>
          </div>

          <div
            role="status"
            aria-live="polite"
            className={`px-3 py-2 rounded-lg text-xs font-medium border ${
              banner.kind === "ok"
                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                : banner.kind === "err"
                  ? "bg-red-500/10 text-red-400 border-red-500/30"
                  : "mission-inset text-muted"
            }`}
          >
            {banner.text}
          </div>
        </section>

        {/* Map + Dispatch / Race */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7">
            <LiveMap
              center={CENTER}
              restaurants={restaurants}
              riders={riders}
              order={order}
              trail={trail}
              isDark={isDark}
              simulating={simulating}
              canSimulate={Boolean(order?.rider_id && ["READY", "PICKED_UP"].includes(order.status))}
              onToggleSimulate={handleToggleSim}
            />
          </div>

          <div className="lg:col-span-5 mission-card p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bike className="w-4 h-4 text-red-500" aria-hidden="true" />
                <h2 className="text-sm font-bold tracking-tight">Async Dispatch &amp; Offers</h2>
              </div>
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold mission-inset">
                {order?.dispatch_status ?? "NONE"}
              </span>
            </div>

            <RaceVisualizer
              results={raceResults}
              running={raceRunning}
              canRun={offers.length > 0}
              onRun={() => void handleRaceTest()}
            />

            <div>
              <h3 className="text-[11px] uppercase tracking-wider text-muted font-semibold mb-2">
                Active Offers ({offers.length})
              </h3>
              <div className="flex flex-col gap-2">
                {offers.length === 0 ? (
                  <p className="text-xs text-muted mission-inset p-3 m-0">
                    {order?.rider_id
                      ? `Assigned to rider ${order.rider_id.slice(0, 8)}…`
                      : "No active offers. Mark an order READY to trigger async dispatch."}
                  </p>
                ) : (
                  offers.map((offer) => (
                    <div
                      key={offer.offer_id}
                      className="mission-inset p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div>
                        <p className="font-bold m-0">
                          {offer.rider.shortId} · {offer.distance_km} km away
                        </p>
                        <p className="font-mono text-[11px] text-muted m-0">
                          TTL {Math.max(0, Math.round((new Date(offer.expires_at).getTime() - Date.now()) / 1000))}s
                          {offer.is_batch_offer ? " · BATCH" : ""}
                        </p>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleAcceptOffer(offer)}
                          className="px-2.5 py-1 rounded-md font-semibold bg-emerald-600 text-white hover:bg-emerald-500 cursor-pointer"
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRejectOffer(offer)}
                          className="px-2.5 py-1 rounded-md font-semibold mission-card hover:border-red-500/50 cursor-pointer"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="flex-1 min-h-0">
              <h3 className="text-[11px] uppercase tracking-wider text-muted font-semibold mb-2">
                Fleet Radar ({riders.length})
              </h3>
              <div className="max-h-[165px] overflow-y-auto flex flex-col gap-1.5 pr-1">
                {riders.length === 0 ? (
                  <p className="text-xs text-muted m-0">No riders seeded yet.</p>
                ) : (
                  riders.map((r) => {
                    const assigned = order?.rider_id === r.id;
                    return (
                      <div
                        key={r.id}
                        className="mission-inset px-3 py-2 flex items-center justify-between text-xs"
                      >
                        <div>
                          <span className="font-semibold">{r.shortId}</span>
                          <span className="font-mono text-[11px] text-muted ml-2">
                            {r.lat.toFixed(4)}, {r.lng.toFixed(4)}
                          </span>
                        </div>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            assigned
                              ? "bg-emerald-500/20 text-emerald-400"
                              : "bg-slate-500/20 text-muted"
                          }`}
                        >
                          {assigned ? "ASSIGNED" : `CAP ${r.capacity}`}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Scrollable Live Project Flowchart */}
        <ProjectFlowChart
          order={order}
          hasFleet={riders.length > 0}
          hasOffer={offers.length > 0}
        />

        {/* Real-Time Telemetry Charts */}
        <TelemetryCharts etaHistory={etaHistory} pingLatencies={pingLatencies} />

        {/* Grounded AI Support + Event Log */}
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <SupportCopilot
            messages={supportMsgs}
            disabled={!order}
            loading={supportLoading}
            latestDelayCategory={delayCategory}
            isDelayed={isDelayed}
            onAsk={(q) => void handleAskSupport(q)}
          />

          <div className="mission-card p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-500" aria-hidden="true" />
                <h2 className="text-sm font-bold tracking-tight">Live SSE &amp; API Stream</h2>
              </div>
              <button
                type="button"
                onClick={() => setLogs([])}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs mission-inset hover:border-red-500/50 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                Clear
              </button>
            </div>
            <div className="h-[290px] overflow-y-auto mission-inset p-3 font-mono text-[11px] flex flex-col gap-1.5">
              {logs.length === 0 ? (
                <p className="text-muted m-auto">Events stream here as you interact with the backend.</p>
              ) : (
                logs.map((entry) => (
                  <div
                    key={entry.id}
                    className={`border-b border-[var(--border-subtle)] pb-1 break-all ${
                      entry.kind === "ok"
                        ? "text-emerald-400"
                        : entry.kind === "warn"
                          ? "text-amber-400"
                          : entry.kind === "err"
                            ? "text-red-400"
                            : "text-muted"
                    }`}
                  >
                    <span className="opacity-65">[{entry.time}]</span>{" "}
                    <span className="font-bold">[{entry.tag}]</span> {entry.message}
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
