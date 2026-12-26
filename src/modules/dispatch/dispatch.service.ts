import crypto from "node:crypto";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import { angleDiffDegrees, bearingDegrees, computeOrderEtaSeconds, haversineKm, round3 } from "../../lib/geo.js";
import { logger } from "../../lib/logger.js";
import { serializeOffer } from "../../lib/serializers.js";
import { locationStore } from "../locations/location.store.js";
import { realtimeHub } from "../realtime/realtime.hub.js";
import { computeSurgeSnapshot } from "../surge/surge.service.js";
import { dispatchQueue, type DispatchJob } from "./dispatch.queue.js";

const OFFER_TTL_MS = env.DISPATCH_OFFER_TTL_SECONDS * 1000;
const BATCH_MAX_RESTAURANT_GAP_KM = 1.5;
const BATCH_MAX_DROPOFF_GAP_KM = 2.5;
const BATCH_MAX_BEARING_DIFF_DEG = 60;
const BATCH_SCORE_BONUS_KM = 0.75; // Effective distance discount when order matches rider's active route

let offerReaperTimer: NodeJS.Timeout | null = null;
let reapingOffers = false;

/**
 * Core async dispatch worker processor (runs from DispatchQueue, NEVER in HTTP request).
 *
 * Concurrency & double-assignment safety:
 * - Uses PostgreSQL row-level conditional updates + transactions.
 * - Never assigns two riders to one order (riderId IS NULL guard + partial unique DB index on accepted offers).
 * - Never exceeds rider capacity (atomic active_order_count < capacity update).
 * - Offers expire after 30s; timeout reaper marks EXPIRED and re-enqueues next-nearest rider.
 */
export async function processDispatchJob(job: DispatchJob): Promise<void> {
  // Fetch order, restaurant, and previous offers in a single DB round-trip
  const now = new Date();
  const order = await prisma.order.findUnique({
    where: { id: job.orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      offers: { select: { riderId: true, status: true, expiresAt: true } },
    },
  });

  if (!order) return;
  if (order.status !== "READY" || order.riderId !== null) {
    // Order was already assigned, picked up, or cancelled before worker ran
    return;
  }

  // If there is already an active unexpired PENDING offer for this order, do not duplicate
  const hasActiveOffer = order.offers.some(
    (o) => o.status === "PENDING" && o.expiresAt.getTime() > now.getTime()
  );
  if (hasActiveOffer) return;

  // Exclude riders who already received an offer for this order in the current cycle
  const excludedRiderIds = new Set(order.offers.map((o) => o.riderId));

  // Determine surge-aware search radius
  const surge = await computeSurgeSnapshot();
  const radii = Array.from(
    new Set([
      env.DISPATCH_BASE_RADIUS_KM,
      surge.recommended_radius_km,
      env.DISPATCH_MAX_RADIUS_KM,
      env.DISPATCH_MAX_RADIUS_KM * 2,
    ])
  ).sort((a, b) => a - b);

  let selectedCandidate: {
    riderId: string;
    distanceKm: number;
    isBatchOffer: boolean;
    batchGroupId: string | null;
  } | null = null;

  for (const radiusKm of radii) {
    const nearby = locationStore.findNearbyRiders(
      { lat: order.restaurant.lat, lng: order.restaurant.lng },
      radiusKm,
      40,
      excludedRiderIds
    );
    if (nearby.length === 0) continue;

    // Load DB capacity and active orders for batching eligibility.
    // Online liveness is already authoritatively verified by locationStore.findNearbyRiders;
    // avoid filtering on lagged DB isOnline flag (write-behind flushes every 5s).
    const dbRiders = await prisma.rider.findMany({
      where: {
        id: { in: nearby.map((n) => n.riderId) },
      },
      include: {
        orders: {
          where: { status: { in: ["READY", "PICKED_UP"] } },
          include: {
            restaurant: { select: { lat: true, lng: true } },
          },
        },
      },
    });
    const riderMap = new Map(dbRiders.map((r) => [r.id, r]));

    // Also skip riders currently holding another unexpired PENDING offer?
    // Allowing up to capacity means a rider with activeOrderCount < capacity can still get an offer.
    const scoredCandidates: Array<{
      riderId: string;
      distanceKm: number;
      scoreKm: number;
      isBatchOffer: boolean;
      batchGroupId: string | null;
    }> = [];

    for (const candidate of nearby) {
      const dbRider = riderMap.get(candidate.riderId);
      if (!dbRider) continue;
      if (dbRider.activeOrderCount >= dbRider.capacity) continue;

      let isBatchOffer = false;
      let batchGroupId: string | null = null;
      let scoreKm = candidate.distanceKm;

      // Bonus: Batching 2 orders on one route to one rider
      if (dbRider.activeOrderCount === 1 && dbRider.capacity >= 2 && dbRider.orders.length === 1) {
        const existingOrder = dbRider.orders[0];
        const restaurantGapKm = haversineKm(
          { lat: existingOrder.restaurant.lat, lng: existingOrder.restaurant.lng },
          { lat: order.restaurant.lat, lng: order.restaurant.lng }
        );
        const dropoffGapKm = haversineKm(
          { lat: existingOrder.deliveryLat, lng: existingOrder.deliveryLng },
          { lat: order.deliveryLat, lng: order.deliveryLng }
        );
        const existingBearing = bearingDegrees(
          { lat: existingOrder.restaurant.lat, lng: existingOrder.restaurant.lng },
          { lat: existingOrder.deliveryLat, lng: existingOrder.deliveryLng }
        );
        const newBearing = bearingDegrees(
          { lat: order.restaurant.lat, lng: order.restaurant.lng },
          { lat: order.deliveryLat, lng: order.deliveryLng }
        );
        const bearingDiff = angleDiffDegrees(existingBearing, newBearing);

        if (
          restaurantGapKm <= BATCH_MAX_RESTAURANT_GAP_KM &&
          (dropoffGapKm <= BATCH_MAX_DROPOFF_GAP_KM || bearingDiff <= BATCH_MAX_BEARING_DIFF_DEG)
        ) {
          isBatchOffer = true;
          batchGroupId = existingOrder.batchGroupId ?? crypto.randomUUID();
          scoreKm = Math.max(0, candidate.distanceKm - BATCH_SCORE_BONUS_KM);
        }
      }

      scoredCandidates.push({
        riderId: candidate.riderId,
        distanceKm: candidate.distanceKm,
        scoreKm,
        isBatchOffer,
        batchGroupId,
      });
    }

    if (scoredCandidates.length > 0) {
      scoredCandidates.sort((a, b) => a.scoreKm - b.scoreKm);
      selectedCandidate = scoredCandidates[0];
      break;
    }
  }

  if (!selectedCandidate) {
    // No riders available right now — mark SEARCHING and retry shortly if attempts remain
    const nextAttempt = order.dispatchAttempts + 1;
    const nextStatus = nextAttempt >= 10 ? "FAILED" : "SEARCHING";
    await prisma.order.update({
      where: { id: order.id },
      data: {
        dispatchStatus: nextStatus,
        dispatchAttempts: nextAttempt,
      },
    });

    realtimeHub.publish(order.id, "dispatch", {
      dispatch_status: nextStatus,
      attempt: nextAttempt,
      message:
        nextStatus === "FAILED"
          ? "No online riders available after max attempts"
          : `No online rider available yet (attempt ${nextAttempt}); retrying`,
    });

    await prisma.orderEvent.create({
      data: {
        orderId: order.id,
        eventType: "DISPATCH_RETRY",
        actorRole: "SYSTEM",
        message:
          nextAttempt >= 10
            ? "No available riders found after maximum dispatch attempts"
            : `No available rider found (attempt ${nextAttempt}); retrying dispatch`,
        metadata: { attempt: nextAttempt, surge_tier: surge.tier },
      },
    });

    if (nextAttempt < 10) {
      dispatchQueue.enqueue(order.id, "REDISPATCH_ORDER", 5000);
    }
    return;
  }

  // Atomically create the offer if order still needs a rider
  const expiresAt = new Date(Date.now() + OFFER_TTL_MS);

  const created = await prisma.$transaction(async (tx) => {
    const freshOrder = await tx.order.findUnique({
      where: { id: order.id },
      select: { id: true, status: true, riderId: true },
    });
    if (!freshOrder || freshOrder.status !== "READY" || freshOrder.riderId !== null) {
      return null;
    }

    // Double-check no concurrent worker created a PENDING offer
    const existingPending = await tx.dispatchOffer.findFirst({
      where: {
        orderId: order.id,
        status: "PENDING",
        expiresAt: { gt: new Date() },
      },
    });
    if (existingPending) return null;

    const offer = await tx.dispatchOffer.create({
      data: {
        orderId: order.id,
        riderId: selectedCandidate!.riderId,
        status: "PENDING",
        distanceKm: round3(selectedCandidate!.distanceKm),
        isBatchOffer: selectedCandidate!.isBatchOffer,
        batchGroupId: selectedCandidate!.batchGroupId,
        expiresAt,
      },
    });

    await tx.order.update({
      where: { id: order.id },
      data: {
        dispatchStatus: "OFFERED",
        dispatchAttempts: { increment: 1 },
      },
    });

    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        eventType: "OFFER_CREATED",
        actorRole: "SYSTEM",
        message: selectedCandidate!.isBatchOffer
          ? `Batch offer sent to rider ${selectedCandidate!.riderId} (${round3(selectedCandidate!.distanceKm)} km away)`
          : `Offer sent to rider ${selectedCandidate!.riderId} (${round3(selectedCandidate!.distanceKm)} km away)`,
        metadata: {
          offer_id: offer.id,
          rider_id: selectedCandidate!.riderId,
          distance_km: round3(selectedCandidate!.distanceKm),
          expires_at: expiresAt.toISOString(),
          is_batch_offer: selectedCandidate!.isBatchOffer,
          surge_tier: surge.tier,
        },
      },
    });

    return offer;
  });

  if (created) {
    realtimeHub.publish(order.id, "dispatch", {
      dispatch_status: "OFFERED",
      offer_id: created.id,
      rider_id: created.riderId,
      distance_km: created.distanceKm,
      expires_at: created.expiresAt.toISOString(),
      is_batch_offer: created.isBatchOffer,
    });
    logger.info("Dispatch offer created", {
      order_id: order.id,
      offer_id: created.id,
      rider_id: created.riderId,
      distance_km: created.distanceKm,
      is_batch: created.isBatchOffer,
    });
  }
}

/**
 * Atomically accept a dispatch offer.
 *
 * Guarantees:
 * 1. Consistent lock ordering: Offer -> Order -> Rider (eliminates deadlocks).
 * 2. Expired offer rejection: WHERE status = 'PENDING' AND expires_at > NOW().
 * 3. Zero double-assignment: conditional UPDATE orders WHERE rider_id IS NULL AND status = 'READY'.
 * 4. Strict capacity bound: conditional UPDATE riders WHERE active_order_count < capacity.
 * 5. Cancels all sibling pending offers for the same order inside the same transaction.
 */
export async function acceptOffer(params: {
  riderId: string;
  offerId: string;
}) {
  const { riderId, offerId } = params;
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    // Step 1: Load offer metadata to return precise error messages on conflict
    const offerSnapshot = await tx.dispatchOffer.findUnique({
      where: { id: offerId },
      include: {
        order: {
          include: {
            restaurant: { select: { id: true, name: true, lat: true, lng: true } },
          },
        },
      },
    });

    if (!offerSnapshot || offerSnapshot.riderId !== riderId) {
      throw Errors.notFound("OFFER_NOT_FOUND", "Dispatch offer not found for this rider");
    }

    if (offerSnapshot.status !== "PENDING") {
      throw Errors.conflict(
        offerSnapshot.status === "EXPIRED" ? "OFFER_EXPIRED" : "OFFER_NOT_PENDING",
        `Offer is already ${offerSnapshot.status.toLowerCase()}`,
        { offer_status: offerSnapshot.status }
      );
    }

    if (offerSnapshot.expiresAt.getTime() <= now.getTime()) {
      await tx.dispatchOffer.updateMany({
        where: { id: offerId, status: "PENDING" },
        data: { status: "EXPIRED", respondedAt: now },
      });
      // Re-dispatch immediately after returning conflict
      setImmediate(() => dispatchQueue.enqueue(offerSnapshot.orderId, "REDISPATCH_ORDER"));
      throw Errors.conflict("OFFER_EXPIRED", "Dispatch offer has expired (30s timeout exceeded)", {
        expired_at: offerSnapshot.expiresAt.toISOString(),
      });
    }

    // Step 2: Atomically claim the offer (only 1 concurrent request can win)
    const offerClaim = await tx.dispatchOffer.updateMany({
      where: {
        id: offerId,
        riderId,
        status: "PENDING",
        expiresAt: { gt: now },
      },
      data: {
        status: "ACCEPTED",
        respondedAt: now,
      },
    });

    if (offerClaim.count === 0) {
      throw Errors.conflict("OFFER_EXPIRED", "Offer is no longer available to accept");
    }

    // Step 3: Atomically assign rider to order (only 1 rider can EVER win)
    const orderClaim = await tx.order.updateMany({
      where: {
        id: offerSnapshot.orderId,
        status: "READY",
        riderId: null,
      },
      data: {
        riderId,
        dispatchStatus: "ASSIGNED",
        assignedAt: now,
        ...(offerSnapshot.batchGroupId ? { batchGroupId: offerSnapshot.batchGroupId } : {}),
      },
    });

    if (orderClaim.count === 0) {
      // Throw inside transaction to roll back offerClaim!
      throw Errors.conflict(
        "ORDER_ALREADY_ASSIGNED",
        "Order has already been assigned to another rider or is no longer READY"
      );
    }

    // Step 4: Atomically increment rider activeOrderCount enforcing capacity
    const riderClaim = await tx.$executeRaw`
      UPDATE riders
      SET active_order_count = active_order_count + 1,
          updated_at = NOW()
      WHERE id = ${riderId}
        AND active_order_count < capacity
    `;

    if (Number(riderClaim) === 0) {
      // Throw inside transaction to roll back both offerClaim and orderClaim!
      throw Errors.conflict(
        "RIDER_AT_CAPACITY",
        "Rider has reached maximum concurrent order capacity"
      );
    }

    // Step 5: If batched, also tag existing active order with the same batchGroupId
    if (offerSnapshot.isBatchOffer && offerSnapshot.batchGroupId) {
      await tx.order.updateMany({
        where: {
          riderId,
          status: { in: ["READY", "PICKED_UP"] },
          batchGroupId: null,
        },
        data: { batchGroupId: offerSnapshot.batchGroupId },
      });
    }

    // Step 6: Cancel any other pending offers for this order
    await tx.dispatchOffer.updateMany({
      where: {
        orderId: offerSnapshot.orderId,
        id: { not: offerId },
        status: "PENDING",
      },
      data: {
        status: "CANCELLED",
        respondedAt: now,
      },
    });

    const riderLoc = locationStore.getRiderLocation(riderId);
    const etaSeconds = computeOrderEtaSeconds({
      status: "READY",
      restaurant: {
        lat: offerSnapshot.order.restaurant.lat,
        lng: offerSnapshot.order.restaurant.lng,
      },
      dropoff: {
        lat: offerSnapshot.order.deliveryLat,
        lng: offerSnapshot.order.deliveryLng,
      },
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      riderSpeedMps: riderLoc?.speedMps ?? null,
    });

    await tx.order.update({
      where: { id: offerSnapshot.orderId },
      data: { etaSeconds },
    });

    await tx.orderEvent.create({
      data: {
        orderId: offerSnapshot.orderId,
        eventType: "RIDER_ASSIGNED",
        fromStatus: "READY",
        toStatus: "READY",
        actorId: riderId,
        actorRole: "RIDER",
        message: `Rider ${riderId} accepted offer and is heading to pickup`,
        metadata: {
          offer_id: offerId,
          eta_seconds: etaSeconds,
          is_batch_offer: offerSnapshot.isBatchOffer,
          batch_group_id: offerSnapshot.batchGroupId,
        },
      },
    });

    const updatedRider = await tx.rider.findUnique({
      where: { id: riderId },
      select: { capacity: true, activeOrderCount: true },
    });

    return {
      offerId,
      orderId: offerSnapshot.orderId,
      riderId,
      etaSeconds,
      isBatchOffer: offerSnapshot.isBatchOffer,
      batchGroupId: offerSnapshot.batchGroupId,
      riderLocation: riderLoc,
      capacity: updatedRider?.capacity ?? null,
      activeOrderCount: updatedRider?.activeOrderCount ?? null,
    };
  });

  // Bind rider -> order in realtime hub so subsequent GPS pings push live SSE events
  realtimeHub.bindRiderToOrder(riderId, result.orderId);
  realtimeHub.publish(result.orderId, "dispatch", {
    dispatch_status: "ASSIGNED",
    offer_id: result.offerId,
    rider_id: result.riderId,
    eta_seconds: result.etaSeconds,
    is_batch_offer: result.isBatchOffer,
    batch_group_id: result.batchGroupId,
    rider_location: result.riderLocation
      ? { lat: result.riderLocation.lat, lng: result.riderLocation.lng }
      : null,
  });

  return {
    accepted: true,
    offer_id: result.offerId,
    order_id: result.orderId,
    rider_id: result.riderId,
    dispatch_status: "ASSIGNED",
    eta_seconds: result.etaSeconds,
    is_batch_offer: result.isBatchOffer,
    batch_group_id: result.batchGroupId,
    rider_active_orders: result.activeOrderCount,
    rider_capacity: result.capacity,
  };
}

/**
 * Reject an offer and immediately enqueue re-dispatch to the next-nearest rider.
 */
export async function rejectOffer(params: { riderId: string; offerId: string }) {
  const { riderId, offerId } = params;
  const now = new Date();

  const offer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
  });
  if (!offer || offer.riderId !== riderId) {
    throw Errors.notFound("OFFER_NOT_FOUND", "Dispatch offer not found for this rider");
  }

  const updated = await prisma.dispatchOffer.updateMany({
    where: { id: offerId, riderId, status: "PENDING" },
    data: { status: "REJECTED", respondedAt: now },
  });
  if (updated.count === 0) {
    throw Errors.conflict("OFFER_NOT_PENDING", `Offer is already ${offer.status.toLowerCase()}`);
  }

  await prisma.orderEvent.create({
    data: {
      orderId: offer.orderId,
      eventType: "OFFER_REJECTED",
      actorId: riderId,
      actorRole: "RIDER",
      message: `Rider ${riderId} rejected offer; re-dispatching to next rider`,
      metadata: { offer_id: offerId },
    },
  });

  dispatchQueue.enqueue(offer.orderId, "REDISPATCH_ORDER");
  return { rejected: true, offer_id: offerId, order_id: offer.orderId };
}

/**
 * List currently active (PENDING and unexpired) offers for a rider.
 */
export async function listActiveOffersForRider(riderId: string) {
  const now = new Date();
  const offers = await prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    orderBy: { offeredAt: "desc" },
  });
  return offers.map(serializeOffer);
}

/**
 * Background reaper: expires PENDING offers past their 30s TTL and enqueues next rider.
 */
export async function reapExpiredOffers(): Promise<number> {
  if (reapingOffers) return 0;
  reapingOffers = true;
  try {
    const now = new Date();
    const expired = await prisma.dispatchOffer.findMany({
      where: {
        status: "PENDING",
        expiresAt: { lte: now },
      },
      select: { id: true, orderId: true, riderId: true },
      take: 100,
    });

    if (expired.length === 0) return 0;

    let count = 0;
    for (const offer of expired) {
      const changed = await prisma.dispatchOffer.updateMany({
        where: { id: offer.id, status: "PENDING" },
        data: { status: "EXPIRED", respondedAt: now },
      });
      if (changed.count > 0) {
        count += 1;
        await prisma.orderEvent.create({
          data: {
            orderId: offer.orderId,
            eventType: "OFFER_EXPIRED",
            actorRole: "SYSTEM",
            message: `Offer to rider ${offer.riderId} expired after ${env.DISPATCH_OFFER_TTL_SECONDS}s; re-dispatching`,
            metadata: { offer_id: offer.id, rider_id: offer.riderId },
          },
        });
        dispatchQueue.enqueue(offer.orderId, "REDISPATCH_ORDER");
      }
    }

    if (count > 0) {
      logger.info("Expired stale dispatch offers and queued re-dispatch", { count });
    }
    return count;
  } catch (err) {
    logger.error("Failed to reap expired offers", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  } finally {
    reapingOffers = false;
  }
}

export function startOfferReaper(): void {
  dispatchQueue.setProcessor(processDispatchJob);
  dispatchQueue.start();
  if (!offerReaperTimer) {
    offerReaperTimer = setInterval(() => {
      void reapExpiredOffers();
    }, 2000);
    offerReaperTimer.unref();
  }
}

export function stopOfferReaper(): void {
  dispatchQueue.stop();
  if (offerReaperTimer) {
    clearInterval(offerReaperTimer);
    offerReaperTimer = null;
  }
}
