import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../lib/auth.js";
import { Errors } from "../../lib/errors.js";
import { validateBody } from "../../lib/validation.js";
import { serializeOrder } from "../../lib/serializers.js";
import { realtimeHub } from "../realtime/realtime.hub.js";
import {
  createOrderIdempotent,
  getOrderWithLiveContext,
  transitionOrderStatus,
} from "./order.service.js";

const orderItemSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  sku: z.string().min(1).max(64).optional(),
  quantity: z.number().int().positive().max(100).default(1),
  price: z.number().nonnegative().optional(),
  unit_price: z.number().nonnegative().optional(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).min(1).max(50).default([{ name: "Standard Order", quantity: 1 }]),
  total: z.number().positive().max(1000000).optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  delivery_address: z.string().max(300).optional(),
  estimated_prep_minutes: z.number().int().min(1).max(120).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  reason: z.string().max(300).optional(),
});

export const orderRouter = Router();

// POST /api/orders (requires Idempotency-Key header)
orderRouter.post(
  "/",
  requireAuth,
  requireRole("CUSTOMER", "ADMIN"),
  validateBody(createOrderSchema),
  async (req, res, next) => {
    try {
      const idempotencyKey = req.header("idempotency-key")?.trim();
      if (!idempotencyKey || idempotencyKey.length < 1 || idempotencyKey.length > 200) {
        throw Errors.badRequest(
          "MISSING_IDEMPOTENCY_KEY",
          "Idempotency-Key header is required for order creation"
        );
      }

      const auth = (req as AuthenticatedRequest).auth!;
      const { order, replayed } = await createOrderIdempotent({
        idempotencyKey,
        customerId: auth.sub,
        input: req.body,
      });

      res.setHeader("Idempotency-Replayed", replayed ? "true" : "false");
      res.status(replayed ? 200 : 201).json(order);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/orders (list scoped by caller role)
orderRouter.get("/", requireAuth, async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    const statusFilter = typeof req.query.status === "string" ? req.query.status : undefined;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50) || 50));

    const where: Record<string, unknown> = {};
    if (statusFilter) where.status = statusFilter;

    if (auth.role === "CUSTOMER") {
      where.customerId = auth.sub;
    } else if (auth.role === "RESTAURANT") {
      where.restaurantId = auth.restaurant_id ?? auth.sub;
    } else if (auth.role === "RIDER") {
      where.riderId = auth.rider_id ?? auth.sub;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        restaurant: { select: { id: true, name: true, lat: true, lng: true, address: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    res.json({ orders: orders.map((o) => serializeOrder(o)) });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/:id
orderRouter.get("/:id", requireAuth, async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    const order = await getOrderWithLiveContext(req.params.id as string, auth);
    res.json(order);
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/:id/status
orderRouter.post(
  "/:id/status",
  requireAuth,
  validateBody(updateStatusSchema),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const updated = await transitionOrderStatus({
        orderId: req.params.id as string,
        targetStatus: req.body.status,
        auth,
        reason: req.body.reason,
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/orders/:id/track (SSE live tracking stream)
orderRouter.get("/:id/track", requireAuth, async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    const orderId = req.params.id as string;

    // Validate access and fetch initial snapshot before switching to SSE headers
    const snapshot = await getOrderWithLiveContext(orderId, auth);

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // Disable nginx proxy buffering
    res.flushHeaders?.();

    const unsubscribe = realtimeHub.subscribe(orderId, res);

    // Send immediate snapshot event so client gets current state & ETA without waiting
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        event: "snapshot",
        order_id: snapshot.id,
        status: snapshot.status,
        dispatch_status: snapshot.dispatch_status,
        rider_id: snapshot.rider_id,
        rider_location: snapshot.rider_location ?? null,
        restaurant: snapshot.restaurant ?? null,
        dropoff: { lat: snapshot.delivery_lat, lng: snapshot.delivery_lng },
        eta_seconds: snapshot.eta_seconds,
        timestamp: new Date().toISOString(),
      })}\n\n`
    );

    // If order already has an assigned rider, ensure hub binding exists (e.g. after server restart)
    if (snapshot.rider_id && (snapshot.status === "READY" || snapshot.status === "PICKED_UP")) {
      realtimeHub.bindRiderToOrder(snapshot.rider_id, snapshot.id);
    }

    req.on("close", () => {
      unsubscribe();
      res.end();
    });
  } catch (err) {
    next(err);
  }
});
