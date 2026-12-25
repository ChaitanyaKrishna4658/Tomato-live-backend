import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../lib/auth.js";
import { Errors } from "../../lib/errors.js";
import { computeOrderEtaSeconds, haversineKm, round3 } from "../../lib/geo.js";
import { validateBody, validateQuery } from "../../lib/validation.js";
import { realtimeHub } from "../realtime/realtime.hub.js";
import { locationStore } from "./location.store.js";

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(60).optional(),
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).default(5),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const locationRouter = Router();

// GET /api/riders/nearby (nearest online riders query)
locationRouter.get(
  "/nearby",
  requireAuth,
  requireRole("ADMIN", "RESTAURANT"),
  validateQuery(nearbyQuerySchema),
  async (req, res, next) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const radiusKm = Number(req.query.radius_km ?? 5);
      const limit = Number(req.query.limit ?? 20);

      const nearby = locationStore.findNearbyRiders({ lat, lng }, radiusKm, limit);
      const dbRiders = nearby.length
        ? await prisma.rider.findMany({
            where: { id: { in: nearby.map((n) => n.riderId) } },
            select: { id: true, name: true, capacity: true, activeOrderCount: true },
          })
        : [];
      const dbMap = new Map(dbRiders.map((r) => [r.id, r]));

      res.json({
        center: { lat, lng },
        radius_km: radiusKm,
        riders: nearby.map((n) => {
          const info = dbMap.get(n.riderId);
          return {
            rider_id: n.riderId,
            name: info?.name ?? null,
            lat: n.lat,
            lng: n.lng,
            distance_km: round3(n.distanceKm),
            capacity: info?.capacity ?? null,
            active_order_count: info?.activeOrderCount ?? null,
            last_ping_at: n.lastPingAt.toISOString(),
          };
        }),
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/riders/:id (rider profile, live location, capacity)
locationRouter.get("/:id", requireAuth, async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    const riderId = req.params.id as string;

    if (auth.role !== "ADMIN" && auth.rider_id !== riderId && auth.sub !== riderId) {
      throw Errors.forbidden("RIDER_ACCESS_DENIED", "Cannot view another rider's details");
    }

    const rider = await prisma.rider.findUnique({ where: { id: riderId } });
    if (!rider) {
      throw Errors.notFound("RIDER_NOT_FOUND", `Rider ${riderId} not found`);
    }

    const liveLoc = locationStore.getRiderLocation(riderId);
    res.json({
      id: rider.id,
      name: rider.name,
      capacity: rider.capacity,
      active_order_count: rider.activeOrderCount,
      is_online: liveLoc !== null,
      location: liveLoc
        ? {
            lat: liveLoc.lat,
            lng: liveLoc.lng,
            heading: liveLoc.heading,
            speed_mps: liveLoc.speedMps,
            updated_at: new Date(liveLoc.lastPingMs).toISOString(),
          }
        : null,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/riders/:id/location (high-frequency GPS ping ingestion, every 5s)
locationRouter.post(
  "/:id/location",
  requireAuth,
  requireRole("RIDER", "ADMIN"),
  validateBody(locationPingSchema),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const riderId = req.params.id as string;

      if (auth.role === "RIDER" && auth.rider_id !== riderId && auth.sub !== riderId) {
        throw Errors.forbidden("RIDER_ACCESS_DENIED", "Cannot update another rider's location");
      }

      const { lat, lng, heading, speed_mps } = req.body;

      // O(1) write into hot spatial grid store (async write-behind flushes to Postgres)
      const entry = locationStore.updateLocation({
        riderId,
        lat,
        lng,
        heading: heading ?? null,
        speedMps: speed_mps ?? null,
      });

      // Fan out live location + updated ETA to SSE subscribers tracking this rider's active orders
      const activeOrderIds = realtimeHub.getActiveOrdersForRider(riderId);
      if (activeOrderIds.length > 0) {
        void broadcastRiderLocation(riderId, activeOrderIds, entry).catch(() => {});
      }

      res.json({
        rider_id: riderId,
        lat: entry.lat,
        lng: entry.lng,
        heading: entry.heading,
        speed_mps: entry.speedMps,
        is_online: true,
        updated_at: new Date(entry.lastPingMs).toISOString(),
      });
    } catch (err) {
      next(err);
    }
  }
);

async function broadcastRiderLocation(
  riderId: string,
  orderIds: string[],
  entry: { lat: number; lng: number; heading: number | null; speedMps: number | null; lastPingMs: number }
): Promise<void> {
  const orders = await prisma.order.findMany({
    where: {
      id: { in: orderIds },
      riderId,
      status: { in: ["READY", "PICKED_UP"] },
    },
    include: {
      restaurant: { select: { lat: true, lng: true } },
    },
  });

  for (const order of orders) {
    const targetPoint =
      order.status === "PICKED_UP"
        ? { lat: order.deliveryLat, lng: order.deliveryLng }
        : { lat: order.restaurant.lat, lng: order.restaurant.lng };

    const distanceToTargetKm = round3(haversineKm({ lat: entry.lat, lng: entry.lng }, targetPoint));
    const etaSeconds = computeOrderEtaSeconds({
      status: order.status,
      restaurant: { lat: order.restaurant.lat, lng: order.restaurant.lng },
      dropoff: { lat: order.deliveryLat, lng: order.deliveryLng },
      riderLocation: { lat: entry.lat, lng: entry.lng },
      riderSpeedMps: entry.speedMps,
    });

    realtimeHub.publish(order.id, "location", {
      rider_id: riderId,
      status: order.status,
      lat: entry.lat,
      lng: entry.lng,
      heading: entry.heading,
      speed_mps: entry.speedMps,
      distance_km: distanceToTargetKm,
      eta_seconds: etaSeconds,
      updated_at: new Date(entry.lastPingMs).toISOString(),
    });
  }
}
