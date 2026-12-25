import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import {
  hashPassword,
  requireAuth,
  signToken,
  verifyPassword,
  type AuthenticatedRequest,
  type UserRole,
} from "../../lib/auth.js";
import { Errors } from "../../lib/errors.js";
import { validateBody } from "../../lib/validation.js";

const registerSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(["CUSTOMER", "RESTAURANT", "RIDER"]).default("CUSTOMER"),
  // Optional fields for RESTAURANT / RIDER registration
  restaurant_name: z.string().min(1).max(150).optional(),
  restaurant_address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  rider_capacity: z.number().int().min(1).max(5).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const authRouter = Router();

authRouter.post("/register", validateBody(registerSchema), async (req, res, next) => {
  try {
    const { email, password, name, role, restaurant_name, restaurant_address, lat, lng, rider_capacity } = req.body;
    const normalizedEmail = email.toLowerCase();

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      throw Errors.conflict("EMAIL_EXISTS", "An account with this email already exists");
    }

    const passwordHash = await hashPassword(password);

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          name,
          passwordHash,
          role,
        },
      });

      let restaurantId: string | undefined;
      let riderId: string | undefined;

      if (role === "RESTAURANT") {
        const restaurant = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: restaurant_name ?? name,
            address: restaurant_address ?? "",
            lat: lat ?? 12.9716,
            lng: lng ?? 77.5946,
          },
        });
        restaurantId = restaurant.id;
      } else if (role === "RIDER") {
        const rider = await tx.rider.create({
          data: {
            userId: user.id,
            name,
            capacity: rider_capacity ?? 2,
            isOnline: false,
            lastLat: lat ?? null,
            lastLng: lng ?? null,
          },
        });
        riderId = rider.id;
      }

      return { user, restaurantId, riderId };
    });

    const token = signToken({
      sub: created.user.id,
      role: created.user.role as UserRole,
      email: created.user.email,
      name: created.user.name,
      ...(created.restaurantId ? { restaurant_id: created.restaurantId } : {}),
      ...(created.riderId ? { rider_id: created.riderId } : {}),
    });

    res.status(201).json({
      token,
      user: {
        id: created.user.id,
        email: created.user.email,
        name: created.user.name,
        role: created.user.role,
        ...(created.restaurantId ? { restaurant_id: created.restaurantId } : {}),
        ...(created.riderId ? { rider_id: created.riderId } : {}),
      },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/login", validateBody(loginSchema), async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: {
        restaurant: { select: { id: true } },
        rider: { select: { id: true } },
      },
    });

    if (!user) {
      throw Errors.unauthorized("INVALID_CREDENTIALS", "Invalid email or password");
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      throw Errors.unauthorized("INVALID_CREDENTIALS", "Invalid email or password");
    }

    const token = signToken({
      sub: user.id,
      role: user.role as UserRole,
      email: user.email,
      name: user.name,
      ...(user.restaurant ? { restaurant_id: user.restaurant.id } : {}),
      ...(user.rider ? { rider_id: user.rider.id } : {}),
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(user.restaurant ? { restaurant_id: user.restaurant.id } : {}),
        ...(user.rider ? { rider_id: user.rider.id } : {}),
      },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.get("/me", requireAuth, async (req, res, next) => {
  try {
    const auth = (req as AuthenticatedRequest).auth!;
    res.json({
      id: auth.sub,
      role: auth.role,
      email: auth.email ?? null,
      name: auth.name ?? null,
      restaurant_id: auth.restaurant_id ?? null,
      rider_id: auth.rider_id ?? null,
    });
  } catch (err) {
    next(err);
  }
});
