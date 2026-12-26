import { ArrowDown, Bot, CheckCircle2, Circle } from "lucide-react";
import type { OrderData } from "../types";

interface ProjectFlowChartProps {
  order: OrderData | null;
  hasFleet: boolean;
  hasOffer: boolean;
}

interface FlowStep {
  num: number;
  title: string;
  subtitle: string;
  detail: string;
  done: boolean;
  active: boolean;
}

export function ProjectFlowChart({ order, hasFleet, hasOffer }: ProjectFlowChartProps) {
  const statusOrder = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];
  const idx = order ? statusOrder.indexOf(order.status) : -1;

  const steps: FlowStep[] = [
    {
      num: 1,
      title: "Seed Actors & Fleet",
      subtitle: "POST /api/eval/actors",
      detail: "Creates online riders, restaurants, and a customer with signed JWT tokens (with 20s heartbeat pings).",
      done: hasFleet,
      active: !hasFleet,
    },
    {
      num: 2,
      title: "Customer Places Order",
      subtitle: "POST /api/orders + Idempotency-Key",
      detail: "Saves order as PLACED with surge pricing. Replaying the same key returns HTTP 200 (never creates a duplicate).",
      done: idx >= 0,
      active: hasFleet && idx === -1,
    },
    {
      num: 3,
      title: "Payment Webhook Verified",
      subtitle: "POST /api/payments/webhook",
      detail: "Checks HMAC-SHA256 signature + 300s replay window. Forged events get HTTP 401. Valid payment moves PLACED → ACCEPTED.",
      done: order?.payment_status === "SUCCEEDED" || idx >= 1,
      active: order?.status === "PLACED",
    },
    {
      num: 4,
      title: "Food Ready & Async Dispatch",
      subtitle: "POST /api/orders/:id/status (READY)",
      detail: "Returns HTTP 200 immediately and queues matching on an 8-worker background pool using our spatial grid.",
      done: idx >= 2,
      active: order?.status === "ACCEPTED",
    },
    {
      num: 5,
      title: "30s Offer & Race-Safe Accept",
      subtitle: "POST /api/riders/:id/offers/:offerId/accept",
      detail: "Fixed DB lock order + UNIQUE partial index guarantee strictly 1 winner (200) and reject concurrent retries (409).",
      done: Boolean(order?.rider_id) || idx >= 3,
      active: order?.status === "READY" && !order?.rider_id && (hasOffer || order?.dispatch_status === "OFFERED" || order?.dispatch_status === "SEARCHING"),
    },
    {
      num: 6,
      title: "Live Map & Dynamic ETA",
      subtitle: "SSE /api/orders/:id/track + GPS pings",
      detail: "O(1) spatial grid absorbs pings every 5s (silent >60s riders go offline) and pushes live coordinates + ETA over SSE.",
      done: idx >= 4,
      active: Boolean(order?.rider_id && ["READY", "PICKED_UP"].includes(order.status)),
    },
    {
      num: 7,
      title: "Rider Picks Up Food",
      subtitle: "READY → PICKED_UP",
      detail: "Confirmed explicitly by the rider (or auto-triggered during Simulate Live Ride upon reaching the restaurant).",
      done: idx >= 3,
      active: order?.status === "READY" && Boolean(order?.rider_id),
    },
    {
      num: 8,
      title: "Order Delivered & Capacity Freed",
      subtitle: "PICKED_UP → DELIVERED",
      detail: "Decrements active_order_count atomically so the rider can accept new orders immediately. Illegal jumps return 409.",
      done: order?.status === "DELIVERED",
      active: order?.status === "PICKED_UP",
    },
  ];

  return (
    <div className="mission-card p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold tracking-tight">End-to-End Project Flowchart</h2>
          <p className="text-[11px] text-muted m-0">
            Scroll down to inspect every step — live stage highlights automatically
          </p>
        </div>
        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold mission-inset">
          8 steps
        </span>
      </div>

      {/* Explicit scrollable vertical flowchart box */}
      <div
        className="h-[260px] overflow-y-scroll pr-2 flex flex-col items-center gap-1"
        role="region"
        aria-label="Scrollable project flowchart"
      >
        {steps.map((step, i) => (
          <div key={step.num} className="w-full flex flex-col items-center">
            <div
              className={`w-full rounded-xl p-3 border transition ${
                step.done
                  ? "bg-emerald-500/10 border-emerald-500/40"
                  : step.active
                    ? "bg-red-500/10 border-red-500/60 shadow-sm shadow-red-500/15"
                    : "mission-inset"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  {step.done ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" aria-hidden="true" />
                  ) : (
                    <Circle
                      className={`w-4 h-4 shrink-0 ${step.active ? "text-red-500 animate-pulse" : "text-slate-500"}`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="text-xs font-bold">
                    {step.num}. {step.title}
                  </span>
                </div>
                <span
                  className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                    step.done
                      ? "bg-emerald-500/20 text-emerald-400"
                      : step.active
                        ? "bg-red-500/20 text-red-400"
                        : "bg-slate-500/20 text-muted"
                  }`}
                >
                  {step.done ? "Done" : step.active ? "Now" : "Next"}
                </span>
              </div>
              <p className="text-[11px] font-mono text-muted mt-1 mb-0.5 pl-6">{step.subtitle}</p>
              <p className="text-[11px] text-muted m-0 pl-6 leading-relaxed">{step.detail}</p>
            </div>

            {i < steps.length - 1 && (
              <ArrowDown className="w-4 h-4 text-muted my-1 shrink-0" aria-hidden="true" />
            )}
          </div>
        ))}

        <ArrowDown className="w-4 h-4 text-muted my-1 shrink-0" aria-hidden="true" />

        <div className="w-full rounded-xl p-3 border border-blue-500/40 bg-blue-500/10">
          <div className="flex items-center gap-2">
            <Bot className="w-4 h-4 text-blue-400 shrink-0" aria-hidden="true" />
            <span className="text-xs font-bold">Anytime: Grounded AI Support</span>
          </div>
          <p className="text-[11px] font-mono text-muted mt-1 mb-0.5 pl-6">POST /api/support/ask</p>
          <p className="text-[11px] text-muted m-0 pl-6 leading-relaxed">
            Runs 4 real read-only tools against PostgreSQL &amp; the location store — never invents a status, and classifies delay reasons for ops.
          </p>
        </div>
      </div>
    </div>
  );
}
