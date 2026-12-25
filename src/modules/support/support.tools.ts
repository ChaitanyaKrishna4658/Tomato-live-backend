import { prisma } from "../../config/db.js";
import { computeOrderEtaSeconds, haversineKm, round2 } from "../../lib/geo.js";
import { locationStore } from "../locations/location.store.js";

export type DelayCategory =
  | "ON_TRACK"
  | "PAYMENT_PENDING"
  | "RESTAURANT_PREP_DELAY"
  | "NO_RIDER_AVAILABLE"
  | "DISPATCH_OFFER_TIMEOUT"
  | "PICKUP_TRANSIT_DELAY"
  | "DELIVERY_TRANSIT_DELAY"
  | "RIDER_OFFLINE"
  | "CANCELLED"
  | "COMPLETED";

export interface DelayClassification {
  category: DelayCategory;
  is_delayed: boolean;
  elapsed_minutes: number;
  summary: string;
}

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

/**
 * Real read-only tool: fetch live order state from PostgreSQL.
 */
export async function toolGetOrderDetails(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true, address: true } },
      rider: { select: { id: true, name: true, capacity: true, activeOrderCount: true } },
      offers: {
        orderBy: { offeredAt: "desc" },
        take: 10,
        select: { id: true, riderId: true, status: true, distanceKm: true, offeredAt: true, expiresAt: true },
      },
    },
  });

  if (!order) return null;

  return {
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    restaurant_name: order.restaurant.name,
    restaurant_location: { lat: order.restaurant.lat, lng: order.restaurant.lng },
    rider_id: order.riderId,
    rider_name: order.rider?.name ?? null,
    status: order.status,
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    total: round2(order.total),
    delivery_location: { lat: order.deliveryLat, lng: order.deliveryLng },
    estimated_prep_minutes: order.estimatedPrepMinutes,
    dispatch_attempts: order.dispatchAttempts,
    created_at: order.createdAt.toISOString(),
    accepted_at: order.acceptedAt?.toISOString() ?? null,
    ready_at: order.readyAt?.toISOString() ?? null,
    assigned_at: order.assignedAt?.toISOString() ?? null,
    picked_up_at: order.pickedUpAt?.toISOString() ?? null,
    delivered_at: order.deliveredAt?.toISOString() ?? null,
    cancelled_at: order.cancelledAt?.toISOString() ?? null,
    cancel_reason: order.cancelReason,
    recent_offers: order.offers.map((o) => ({
      offer_id: o.id,
      rider_id: o.riderId,
      status: o.status,
      distance_km: o.distanceKm,
      offered_at: o.offeredAt.toISOString(),
      expires_at: o.expiresAt.toISOString(),
    })),
  };
}

/**
 * Real read-only tool: fetch immutable order timeline events from PostgreSQL.
 */
export async function toolGetOrderTimeline(orderId: string) {
  const events = await prisma.orderEvent.findMany({
    where: { orderId },
    orderBy: { createdAt: "asc" },
    select: {
      eventType: true,
      fromStatus: true,
      toStatus: true,
      actorRole: true,
      message: true,
      createdAt: true,
    },
  });
  return events.map((e) => ({
    event_type: e.eventType,
    from_status: e.fromStatus,
    to_status: e.toStatus,
    actor_role: e.actorRole,
    message: e.message,
    at: e.createdAt.toISOString(),
  }));
}

/**
 * Real read-only tool: fetch live rider location and compute current ETA.
 */
export function toolGetRiderLocationAndEta(order: NonNullable<Awaited<ReturnType<typeof toolGetOrderDetails>>>) {
  const riderLoc = order.rider_id ? locationStore.getRiderLocation(order.rider_id) : null;
  const lastKnown = order.rider_id ? locationStore.getLastKnownLocation(order.rider_id) : null;

  const etaSeconds = computeOrderEtaSeconds({
    status: order.status,
    restaurant: order.restaurant_location,
    dropoff: order.delivery_location,
    riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : lastKnown ? { lat: lastKnown.lat, lng: lastKnown.lng } : null,
    riderSpeedMps: riderLoc?.speedMps ?? lastKnown?.speedMps ?? null,
    estimatedPrepMinutes: order.estimated_prep_minutes,
    acceptedAt: order.accepted_at ? new Date(order.accepted_at) : null,
  });

  const distanceToDestinationKm =
    (riderLoc || lastKnown) && order.status === "PICKED_UP"
      ? round2(
          haversineKm(
            { lat: (riderLoc ?? lastKnown)!.lat, lng: (riderLoc ?? lastKnown)!.lng },
            order.delivery_location
          )
        )
      : (riderLoc || lastKnown) && order.status === "READY"
        ? round2(
            haversineKm(
              { lat: (riderLoc ?? lastKnown)!.lat, lng: (riderLoc ?? lastKnown)!.lng },
              order.restaurant_location
            )
          )
        : null;

  return {
    rider_id: order.rider_id,
    rider_online: order.rider_id ? riderLoc !== null : false,
    rider_location: riderLoc
      ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: new Date(riderLoc.lastPingMs).toISOString() }
      : null,
    seconds_since_last_ping: lastKnown ? Math.round((Date.now() - lastKnown.lastPingMs) / 1000) : null,
    distance_to_next_stop_km: distanceToDestinationKm,
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds !== null ? Math.ceil(etaSeconds / 60) : null,
  };
}

/**
 * Deterministic operational delay reason classifier grounded in real timestamps & offer records.
 */
export function toolClassifyDelayReason(
  order: NonNullable<Awaited<ReturnType<typeof toolGetOrderDetails>>>,
  riderEta: ReturnType<typeof toolGetRiderLocationAndEta>
): DelayClassification {
  const nowMs = Date.now();
  const createdMs = new Date(order.created_at).getTime();
  const elapsedMinutes = Math.round((nowMs - createdMs) / 60000);

  if (order.status === "DELIVERED") {
    return {
      category: "COMPLETED",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: "Order has already been delivered.",
    };
  }

  if (order.status === "CANCELLED") {
    return {
      category: "CANCELLED",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: order.cancel_reason ? `Order was cancelled: ${order.cancel_reason}` : "Order was cancelled.",
    };
  }

  if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
    return {
      category: "PAYMENT_PENDING",
      is_delayed: elapsedMinutes >= 3,
      elapsed_minutes: elapsedMinutes,
      summary: `Order is awaiting payment confirmation (status: PLACED, payment_status: ${order.payment_status}).`,
    };
  }

  if (order.status === "ACCEPTED" && order.accepted_at) {
    const prepMinutes = Math.round((nowMs - new Date(order.accepted_at).getTime()) / 60000);
    if (prepMinutes > order.estimated_prep_minutes) {
      return {
        category: "RESTAURANT_PREP_DELAY",
        is_delayed: true,
        elapsed_minutes: elapsedMinutes,
        summary: `Restaurant preparation is taking longer than expected (${prepMinutes} min vs ${order.estimated_prep_minutes} min estimate).`,
      };
    }
    return {
      category: "ON_TRACK",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: `Restaurant is preparing the order (${prepMinutes}/${order.estimated_prep_minutes} min elapsed).`,
    };
  }

  if (order.status === "READY" && !order.rider_id) {
    const expiredOffers = order.recent_offers.filter((o) => o.status === "EXPIRED" || o.status === "REJECTED").length;
    const readyMinutes = order.ready_at ? Math.round((nowMs - new Date(order.ready_at).getTime()) / 60000) : 0;

    if (expiredOffers > 0) {
      return {
        category: "DISPATCH_OFFER_TIMEOUT",
        is_delayed: true,
        elapsed_minutes: elapsedMinutes,
        summary: `${expiredOffers} previous rider offer(s) timed out or were declined while finding a rider.`,
      };
    }

    if (readyMinutes >= 2 || order.dispatch_status === "FAILED") {
      return {
        category: "NO_RIDER_AVAILABLE",
        is_delayed: true,
        elapsed_minutes: elapsedMinutes,
        summary: `Order is READY but no nearby rider with available capacity has accepted yet (${readyMinutes} min waiting, dispatch_status: ${order.dispatch_status}).`,
      };
    }

    return {
      category: "ON_TRACK",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: `Order is READY and dispatch is actively matching the nearest rider (dispatch_status: ${order.dispatch_status}).`,
    };
  }

  if (order.rider_id && !riderEta.rider_online) {
    return {
      category: "RIDER_OFFLINE",
      is_delayed: true,
      elapsed_minutes: elapsedMinutes,
      summary: `Assigned rider has not sent a GPS ping for ${riderEta.seconds_since_last_ping ?? "over 60"} seconds and is marked offline.`,
    };
  }

  if (order.status === "READY" && order.rider_id) {
    const waitMin = order.assigned_at ? Math.round((nowMs - new Date(order.assigned_at).getTime()) / 60000) : 0;
    if (waitMin >= 8) {
      return {
        category: "PICKUP_TRANSIT_DELAY",
        is_delayed: true,
        elapsed_minutes: elapsedMinutes,
        summary: `Rider was assigned ${waitMin} min ago and has not yet picked up the order from the restaurant.`,
      };
    }
    return {
      category: "ON_TRACK",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: `Rider is assigned and on the way to pick up your order from ${order.restaurant_name}.`,
    };
  }

  if (order.status === "PICKED_UP") {
    const transitMin = order.picked_up_at ? Math.round((nowMs - new Date(order.picked_up_at).getTime()) / 60000) : 0;
    if (transitMin >= 25) {
      return {
        category: "DELIVERY_TRANSIT_DELAY",
        is_delayed: true,
        elapsed_minutes: elapsedMinutes,
        summary: `Order has been in transit for ${transitMin} min (possible traffic or long route delay).`,
      };
    }
    return {
      category: "ON_TRACK",
      is_delayed: false,
      elapsed_minutes: elapsedMinutes,
      summary: `Order has been picked up and is on the way to delivery.`,
    };
  }

  return {
    category: "ON_TRACK",
    is_delayed: false,
    elapsed_minutes: elapsedMinutes,
    summary: `Order is currently in status ${order.status}.`,
  };
}
