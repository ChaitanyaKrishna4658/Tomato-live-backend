import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../lib/auth.js";
import { validateBody } from "../../lib/validation.js";

const createRestaurantSchema = z.object({
  name: z.string().min(1).max(150),
  address: z.string().max(300).default(""),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const restaurantRouter = Router();

restaurantRouter.get("/", async (_req, res, next) => {
  try {
    const restaurants = await prisma.restaurant.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    res.json({
      restaurants: restaurants.map((r) => ({
        id: r.id,
        name: r.name,
        address: r.address,
        lat: r.lat,
        lng: r.lng,
      })),
    });
  } catch (err) {
    next(err);
  }
});

restaurantRouter.post(
  "/",
  requireAuth,
  requireRole("ADMIN", "RESTAURANT"),
  validateBody(createRestaurantSchema),
  async (req, res, next) => {
    try {
      const auth = (req as AuthenticatedRequest).auth!;
      const restaurant = await prisma.restaurant.create({
        data: {
          name: req.body.name,
          address: req.body.address,
          lat: req.body.lat,
          lng: req.body.lng,
          ...(auth.role === "RESTAURANT" ? { userId: auth.sub } : {}),
        },
      });
      res.status(201).json({
        id: restaurant.id,
        name: restaurant.name,
        address: restaurant.address,
        lat: restaurant.lat,
        lng: restaurant.lng,
      });
    } catch (err) {
      next(err);
    }
  }
);
