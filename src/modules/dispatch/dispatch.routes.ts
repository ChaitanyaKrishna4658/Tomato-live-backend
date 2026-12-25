import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../lib/auth.js";
import { Errors } from "../../lib/errors.js";
import { acceptOffer, listActiveOffersForRider, rejectOffer } from "./dispatch.service.js";

export const dispatchRouter = Router();

// GET /api/riders/:id/offers
// Exact test hook contract: returns { offers: [{ offer_id, order_id, ... }] }
dispatchRouter.get(
  "/:id/offers",
  requireAuth,
  requireRole("RIDER", "ADMIN"),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const riderId = req.params.id as string;

      if (auth.role === "RIDER" && auth.rider_id !== riderId && auth.sub !== riderId) {
        throw Errors.forbidden("RIDER_ACCESS_DENIED", "Cannot view another rider's offers");
      }

      const offers = await listActiveOffersForRider(riderId);
      res.json({ offers });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/offers/:offerId/accept
dispatchRouter.post(
  "/:id/offers/:offerId/accept",
  requireAuth,
  requireRole("RIDER", "ADMIN"),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const riderId = req.params.id as string;
      const offerId = req.params.offerId as string;

      if (auth.role === "RIDER" && auth.rider_id !== riderId && auth.sub !== riderId) {
        throw Errors.forbidden("RIDER_ACCESS_DENIED", "Cannot accept another rider's offer");
      }

      const result = await acceptOffer({ riderId, offerId });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/offers/:offerId/reject
dispatchRouter.post(
  "/:id/offers/:offerId/reject",
  requireAuth,
  requireRole("RIDER", "ADMIN"),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const riderId = req.params.id as string;
      const offerId = req.params.offerId as string;

      if (auth.role === "RIDER" && auth.rider_id !== riderId && auth.sub !== riderId) {
        throw Errors.forbidden("RIDER_ACCESS_DENIED", "Cannot reject another rider's offer");
      }

      const result = await rejectOffer({ riderId, offerId });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);
