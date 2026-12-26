import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import type { AuthPayload } from "../../lib/auth.js";
import { assertOrderAccess } from "../orders/order.service.js";
import {
  toolClassifyDelayReason,
  toolGetOrderDetails,
  toolGetOrderTimeline,
  toolGetRiderLocationAndEta,
  type DelayClassification,
  type ToolCallTrace,
} from "./support.tools.js";

export interface SupportAnswer {
  order_id: string;
  answer: string;
  grounded_status: string;
  payment_status: string;
  dispatch_status: string;
  eta_seconds: number | null;
  delay_classification: DelayClassification;
  tool_calls: ToolCallTrace[];
  provider: "gemini" | "openai" | "grounded-engine";
}

/**
 * M7: Grounded AI support agent.
 * Always executes real read-only tools against PostgreSQL & LocationStore FIRST,
 * ensuring status/ETA/delay facts are 100% grounded and never hallucinated.
 * Optionally uses Gemini or OpenAI to phrase the response from tool outputs only.
 */
export async function askSupportAboutOrder(params: {
  orderId: string;
  question: string;
  auth: AuthPayload;
}): Promise<SupportAnswer> {
  const { orderId, question, auth } = params;
  const toolCalls: ToolCallTrace[] = [];

  // Tool 1: Real DB order details
  const order = await toolGetOrderDetails(orderId);
  toolCalls.push({
    tool: "get_order_details",
    args: { order_id: orderId },
    result: order ? { id: order.id, status: order.status, payment_status: order.payment_status, dispatch_status: order.dispatch_status, rider_id: order.rider_id } : null,
  });

  if (!order) {
    throw Errors.notFound("ORDER_NOT_FOUND", `Order ${orderId} was not found`);
  }

  assertOrderAccess(
    {
      customerId: order.customer_id,
      restaurantId: order.restaurant_id,
      riderId: order.rider_id,
    },
    auth
  );

  // Tool 2: Real immutable timeline
  const timeline = await toolGetOrderTimeline(orderId);
  toolCalls.push({
    tool: "get_order_timeline",
    args: { order_id: orderId },
    result: { event_count: timeline.length, latest: timeline[timeline.length - 1] ?? null },
  });

  // Tool 3: Real live rider location & ETA
  const riderEta = toolGetRiderLocationAndEta(order);
  toolCalls.push({
    tool: "get_rider_location_and_eta",
    args: { order_id: orderId, rider_id: order.rider_id },
    result: riderEta,
  });

  // Tool 4: Real delay reason classifier
  const delay = toolClassifyDelayReason(order, riderEta);
  toolCalls.push({
    tool: "classify_delay_reason",
    args: { order_id: orderId },
    result: delay,
  });

  // Persist classified delay reason for ops visibility when delayed
  if (delay.is_delayed) {
    await prisma.order.update({
      where: { id: orderId },
      data: { delayReason: delay.category },
    });
  }

  const groundedContext = {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    dispatch_status: order.dispatch_status,
    restaurant_name: order.restaurant_name,
    total: order.total,
    rider_id: order.rider_id,
    rider_online: riderEta.rider_online,
    distance_to_next_stop_km: riderEta.distance_to_next_stop_km,
    eta_seconds: riderEta.eta_seconds,
    eta_minutes: riderEta.eta_minutes,
    delay_classification: delay,
    recent_events: timeline.slice(-5),
  };

  // Optional LLM phrasing strictly constrained to tool output
  if (env.GEMINI_API_KEY) {
    const llmAnswer = await callGeminiGrounded(env.GEMINI_API_KEY, question, groundedContext);
    if (llmAnswer) {
      return {
        order_id: order.id,
        answer: llmAnswer,
        grounded_status: order.status,
        payment_status: order.payment_status,
        dispatch_status: order.dispatch_status,
        eta_seconds: riderEta.eta_seconds,
        delay_classification: delay,
        tool_calls: toolCalls,
        provider: "gemini",
      };
    }
  }

  if (env.OPENAI_API_KEY) {
    const llmAnswer = await callOpenAIGrounded(env.OPENAI_API_KEY, question, groundedContext);
    if (llmAnswer) {
      return {
        order_id: order.id,
        answer: llmAnswer,
        grounded_status: order.status,
        payment_status: order.payment_status,
        dispatch_status: order.dispatch_status,
        eta_seconds: riderEta.eta_seconds,
        delay_classification: delay,
        tool_calls: toolCalls,
        provider: "openai",
      };
    }
  }

  // Deterministic grounded response builder (never invents statuses or ETAs)
  const answer = buildDeterministicAnswer(question, order, riderEta, delay);

  return {
    order_id: order.id,
    answer,
    grounded_status: order.status,
    payment_status: order.payment_status,
    dispatch_status: order.dispatch_status,
    eta_seconds: riderEta.eta_seconds,
    delay_classification: delay,
    tool_calls: toolCalls,
    provider: "grounded-engine",
  };
}

function buildDeterministicAnswer(
  question: string,
  order: NonNullable<Awaited<ReturnType<typeof toolGetOrderDetails>>>,
  riderEta: ReturnType<typeof toolGetRiderLocationAndEta>,
  delay: DelayClassification
): string {
  const q = question.toLowerCase();
  const asksPayment = /\b(pay|paid|payment|total|price|bill|cost|amount|charge|money)\b/.test(q);
  const asksRider = /\b(rider|driver|delivery person|delivery partner|who is|who)\b/.test(q);
  const asksDelay = /\b(late|delay|delayed|slow|why|long|wait|waiting|stuck|issue|problem)\b/.test(q);
  const asksEta = /\b(eta|when|how long|time|arrive|arriving|minutes|mins)\b/.test(q);
  const asksWhere = /\b(where|track|location|far)\b/.test(q);

  const etaShort =
    riderEta.eta_minutes !== null && order.status !== "DELIVERED" && order.status !== "CANCELLED"
      ? `~${riderEta.eta_minutes} min`
      : null;

  // 1. Payment / bill question (takes priority even when question says "payment status")
  if (asksPayment && !asksWhere && !asksDelay) {
    return `Total: ₹${order.total}. Payment status: ${order.payment_status}. Order status: ${order.status}.`;
  }

  // 2. Rider identity question
  if (asksRider && !asksDelay && !asksWhere) {
    if (!order.rider_id) {
      return `No rider is assigned yet. Order status is ${order.status} (dispatch: ${order.dispatch_status}).`;
    }
    const onlineText = riderEta.rider_online ? "online" : "currently offline";
    const distText =
      riderEta.distance_to_next_stop_km !== null ? `, ${riderEta.distance_to_next_stop_km} km away` : "";
    return `Your rider is ${order.rider_id.slice(0, 8)} (${onlineText}${distText}). Order status: ${order.status}.`;
  }

  // 3. Delay-focused question ("Why is it late?")
  if (asksDelay && !asksWhere) {
    if (order.status === "DELIVERED") {
      return `Your order is already DELIVERED — no active delay.`;
    }
    if (order.status === "CANCELLED") {
      return `Your order is CANCELLED${order.cancel_reason ? ` (${order.cancel_reason})` : ""}.`;
    }
    if (delay.is_delayed) {
      return `Delay reason [${delay.category}]: ${delay.summary} (Status: ${order.status}${etaShort ? `, ETA: ${etaShort}` : ""}).`;
    }
    return `No delay detected — your order is on track (Status: ${order.status}${etaShort ? `, ETA: ${etaShort}` : ""}). ${delay.summary}`;
  }

  // 4. ETA-focused question ("How long?" / "What is the ETA?")
  if (asksEta && !asksWhere && !asksDelay) {
    if (order.status === "DELIVERED") {
      return `Your order has already been DELIVERED.`;
    }
    if (order.status === "CANCELLED") {
      return `Your order is CANCELLED, so there is no ETA.`;
    }
    const distText =
      riderEta.distance_to_next_stop_km !== null ? ` (${riderEta.distance_to_next_stop_km} km away)` : "";
    return `ETA: ${etaShort ?? "calculating"}${distText}. Current status: ${order.status}.`;
  }

  // 5. Location / status / combined question ("Where is my order?")
  let core: string;
  switch (order.status) {
    case "PLACED":
      core = `Status: PLACED. Waiting for payment confirmation (payment: ${order.payment_status}).`;
      break;
    case "ACCEPTED":
      core = `Status: ACCEPTED. ${order.restaurant_name} is preparing your food${etaShort ? ` (ETA: ${etaShort})` : ""}.`;
      break;
    case "READY":
      if (order.rider_id) {
        const dist =
          riderEta.distance_to_next_stop_km !== null ? `, ${riderEta.distance_to_next_stop_km} km from restaurant` : "";
        core = `Status: READY at ${order.restaurant_name}. Rider assigned${dist}${etaShort ? ` (ETA: ${etaShort})` : ""}.`;
      } else {
        core = `Status: READY at ${order.restaurant_name}. Finding a nearby rider (dispatch: ${order.dispatch_status})${etaShort ? ` (ETA: ${etaShort})` : ""}.`;
      }
      break;
    case "PICKED_UP": {
      const dist =
        riderEta.distance_to_next_stop_km !== null ? ` Rider is ${riderEta.distance_to_next_stop_km} km away.` : "";
      core = `Status: PICKED_UP — on the way to you.${dist}${etaShort ? ` ETA: ${etaShort}.` : ""}`;
      break;
    }
    case "DELIVERED":
      core = `Status: DELIVERED. Enjoy your meal!`;
      break;
    case "CANCELLED":
      core = `Status: CANCELLED.${order.cancel_reason ? ` Reason: ${order.cancel_reason}.` : ""}`;
      break;
    default:
      core = `Status: ${order.status}.`;
  }

  // Only append delay reason if the user asked about delay or the order is actually delayed
  if (asksDelay || delay.is_delayed) {
    return `${core} Delay [${delay.category}]: ${delay.summary}`;
  }
  return core;
}

async function callGeminiGrounded(
  apiKey: string,
  question: string,
  context: Record<string, unknown>
): Promise<string | null> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text:
                    "You are Tomato Live customer support. Answer concisely ONLY using the verified tool output below. " +
                    "NEVER invent or alter the order status, ETA, or delay reason. Always mention the exact status string.\n\n" +
                    `Tool Data:\n${JSON.stringify(context)}\n\nCustomer Question: ${question}`,
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
  } catch {
    return null;
  }
}

async function callOpenAIGrounded(
  apiKey: string,
  question: string,
  context: Record<string, unknown>
): Promise<string | null> {
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "You are Tomato Live customer support. Answer concisely ONLY using the provided tool output JSON. " +
              "NEVER invent a status, ETA, or delay cause. Quote the exact order status string.",
          },
          {
            role: "user",
            content: `Tool Data:\n${JSON.stringify(context)}\n\nQuestion: ${question}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Ops endpoint: classify delay reasons across all active orders.
 */
export async function getOpsDelayReport() {
  const activeOrders = await prisma.order.findMany({
    where: {
      status: { in: ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 200,
  });

  const breakdown: Record<string, number> = {};
  const delayedOrders: Array<{
    order_id: string;
    status: string;
    category: string;
    elapsed_minutes: number;
    summary: string;
  }> = [];

  for (const row of activeOrders) {
    const details = await toolGetOrderDetails(row.id);
    if (!details) continue;
    const riderEta = toolGetRiderLocationAndEta(details);
    const delay = toolClassifyDelayReason(details, riderEta);
    breakdown[delay.category] = (breakdown[delay.category] ?? 0) + 1;

    if (delay.is_delayed) {
      delayedOrders.push({
        order_id: details.id,
        status: details.status,
        category: delay.category,
        elapsed_minutes: delay.elapsed_minutes,
        summary: delay.summary,
      });
    }
  }

  return {
    total_active_orders: activeOrders.length,
    delayed_count: delayedOrders.length,
    breakdown,
    delayed_orders: delayedOrders,
  };
}
