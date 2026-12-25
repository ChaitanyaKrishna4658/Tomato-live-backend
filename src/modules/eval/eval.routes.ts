import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { signToken } from "../../lib/auth.js";
import { Errors } from "../../lib/errors.js";
import { validateBody } from "../../lib/validation.js";
import { locationStore } from "../locations/location.store.js";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const evalRouter = Router();

/**
 * POST /api/eval/actors
 * Exact contract required by automated evaluation harness.
 * Gated behind ENABLE_EVAL_HOOKS=true env flag.
 */
evalRouter.post("/actors", validateBody(evalActorsSchema), async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw Errors.notFound("ROUTE_NOT_FOUND", "Evaluation hooks are disabled on this deployment");
    }

    const { riders: riderCount, restaurants: restaurantCount, customers: customerCount, near, rider_capacity } = req.body;
    const batchId = crypto.randomUUID().slice(0, 8);
    // Pre-computed placeholder hash (never used to log in since eval uses minted JWTs)
    const dummyHash = "$2a$10$evalhookplaceholderhash000000000000000000000000000000";
    const now = new Date();

    const createdRiders: Array<{ id: string; token: string; capacity: number }> = [];
    const createdRestaurants: Array<{ id: string; token: string }> = [];
    const createdCustomers: Array<{ id: string; token: string }> = [];

    // Bulk-create riders scattered slightly around `near` so nearest-rider tests behave naturally
    if (riderCount > 0) {
      const userData = [];
      const riderData = [];
      for (let i = 0; i < riderCount; i++) {
        const userId = crypto.randomUUID();
        const riderId = crypto.randomUUID();
        const angle = (2 * Math.PI * i) / Math.max(1, riderCount);
        const radiusDeg = 0.001 + (i % 10) * 0.0008;
        const lat = near.lat + Math.sin(angle) * radiusDeg;
        const lng = near.lng + Math.cos(angle) * radiusDeg;

        userData.push({
          id: userId,
          email: `eval-rider-${batchId}-${i}@tomato.test`,
          name: `Eval Rider ${i + 1}`,
          passwordHash: dummyHash,
          role: "RIDER" as const,
        });
        riderData.push({
          id: riderId,
          userId,
          name: `Eval Rider ${i + 1}`,
          capacity: rider_capacity,
          activeOrderCount: 0,
          isOnline: true,
          lastLat: lat,
          lastLng: lng,
          lastPingAt: now,
        });
      }

      await prisma.$transaction([
        prisma.user.createMany({ data: userData }),
        prisma.rider.createMany({ data: riderData }),
      ]);

      for (const r of riderData) {
        // Seed directly into hot LocationStore so riders are discoverable immediately
        locationStore.updateLocation({
          riderId: r.id,
          lat: r.lastLat,
          lng: r.lastLng,
          timestampMs: now.getTime(),
          markDirty: false,
        });
        createdRiders.push({
          id: r.id,
          token: signToken({ sub: r.userId, role: "RIDER", rider_id: r.id, name: r.name }),
          capacity: r.capacity,
        });
      }
    }

    // Bulk-create restaurants near `near`
    if (restaurantCount > 0) {
      const userData = [];
      const restaurantData = [];
      for (let i = 0; i < restaurantCount; i++) {
        const userId = crypto.randomUUID();
        const restaurantId = crypto.randomUUID();
        const lat = near.lat + (i === 0 ? 0 : ((i % 5) - 2) * 0.002);
        const lng = near.lng + (i === 0 ? 0 : (Math.floor(i / 5) % 5) * 0.002);

        userData.push({
          id: userId,
          email: `eval-rest-${batchId}-${i}@tomato.test`,
          name: `Eval Restaurant ${i + 1}`,
          passwordHash: dummyHash,
          role: "RESTAURANT" as const,
        });
        restaurantData.push({
          id: restaurantId,
          userId,
          name: `Eval Restaurant ${i + 1}`,
          address: `Eval Street ${i + 1}`,
          lat,
          lng,
        });
      }

      await prisma.$transaction([
        prisma.user.createMany({ data: userData }),
        prisma.restaurant.createMany({ data: restaurantData }),
      ]);

      for (const rest of restaurantData) {
        createdRestaurants.push({
          id: rest.id,
          token: signToken({ sub: rest.userId, role: "RESTAURANT", restaurant_id: rest.id, name: rest.name }),
        });
      }
    }

    // Bulk-create customers
    if (customerCount > 0) {
      const userData = [];
      for (let i = 0; i < customerCount; i++) {
        const userId = crypto.randomUUID();
        userData.push({
          id: userId,
          email: `eval-cust-${batchId}-${i}@tomato.test`,
          name: `Eval Customer ${i + 1}`,
          passwordHash: dummyHash,
          role: "CUSTOMER" as const,
        });
      }

      await prisma.user.createMany({ data: userData });

      for (const c of userData) {
        createdCustomers.push({
          id: c.id,
          token: signToken({ sub: c.id, role: "CUSTOMER", name: c.name }),
        });
      }
    }

    res.status(201).json({
      riders: createdRiders,
      restaurants: createdRestaurants,
      customers: createdCustomers,
    });
  } catch (err) {
    next(err);
  }
});
