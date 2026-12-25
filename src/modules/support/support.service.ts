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
  const asksDelay = /late|delay|slow|why|long|wait|stuck/.test(q);
  const etaPhrase =
    riderEta.eta_minutes !== null && order.status !== "DELIVERED" && order.status !== "CANCELLED"
      ? ` Estimated ETA: ~${riderEta.eta_minutes} min (${riderEta.eta_seconds}s).`
      : "";

  let statusLine = `Your order (${order.id}) from ${order.restaurant_name} is currently ${order.status}.`;

  if (order.status === "PLACED") {
    statusLine = `Your order (${order.id}) is currently PLACED (payment status: ${order.payment_status}). It will move to ACCEPTED once payment is confirmed.`;
  } else if (order.status === "ACCEPTED") {
    statusLine = `Your order (${order.id}) is ACCEPTED and being prepared by ${order.restaurant_name}.${etaPhrase}`;
  } else if (order.status === "READY") {
    if (order.rider_id) {
      const dist =
        riderEta.distance_to_next_stop_km !== null
          ? ` (${riderEta.distance_to_next_stop_km} km from the restaurant)`
          : "";
      statusLine = `Your order (${order.id}) is READY. Rider ${order.rider_id} is assigned${dist} and heading to pick it up.${etaPhrase}`;
    } else {
      statusLine = `Your order (${order.id}) is READY at ${order.restaurant_name}. We are currently matching a rider (dispatch status: ${order.dispatch_status}).${etaPhrase}`;
    }
  } else if (order.status === "PICKED_UP") {
    const dist =
      riderEta.distance_to_next_stop_km !== null
        ? ` Rider is ${riderEta.distance_to_next_stop_km} km away.`
        : "";
    statusLine = `Your order (${order.id}) is PICKED_UP and on its way to you.${dist}${etaPhrase}`;
  } else if (order.status === "DELIVERED") {
    statusLine = `Your order (${order.id}) has been DELIVERED.`;
  } else if (order.status === "CANCELLED") {
    statusLine = `Your order (${order.id}) is CANCELLED.${order.cancel_reason ? ` Reason: ${order.cancel_reason}.` : ""}`;
  }

  if (asksDelay || delay.is_delayed) {
    return `${statusLine} Delay check [${delay.category}]: ${delay.summary}`;
  }

  return statusLine;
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
