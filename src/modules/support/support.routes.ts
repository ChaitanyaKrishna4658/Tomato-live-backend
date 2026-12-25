import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../lib/auth.js";
import { validateBody } from "../../lib/validation.js";
import { dispatchQueue } from "../dispatch/dispatch.queue.js";
import { locationStore } from "../locations/location.store.js";
import { realtimeHub } from "../realtime/realtime.hub.js";
import { computeSurgeSnapshot } from "../surge/surge.service.js";
import { askSupportAboutOrder, getOpsDelayReport } from "./support.service.js";

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(500),
});

export const supportRouter = Router();

// POST /api/support/ask
supportRouter.post("/ask", requireAuth, validateBody(askSchema), async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    const response = await askSupportAboutOrder({
      orderId: req.body.order_id,
      question: req.body.question,
      auth,
    });
    res.json(response);
  } catch (err) {
    next(err);
  }
});

export const opsRouter = Router();

// GET /api/ops/delays (classified delay reasons across active orders)
opsRouter.get("/delays", requireAuth, requireRole("ADMIN"), async (_req, res, next) => {
  try {
    const report = await getOpsDelayReport();
    res.json(report);
  } catch (err) {
    next(err);
  }
});

// GET /api/ops/metrics (live system metrics & surge state)
opsRouter.get("/metrics", requireAuth, requireRole("ADMIN"), async (_req, res, next) => {
  try {
    const surge = await computeSurgeSnapshot();
    res.json({
      surge,
      dispatch_queue: dispatchQueue.getStats(),
      locations: locationStore.getStats(),
      realtime: realtimeHub.getStats(),
      uptime_seconds: Math.round(process.uptime()),
    });
  } catch (err) {
    next(err);
  }
});
