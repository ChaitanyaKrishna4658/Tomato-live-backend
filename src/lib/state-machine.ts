import { Errors } from "./errors.js";
import type { UserRole } from "./auth.js";

export type OrderStatus = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";

export const LEGAL_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_ALLOWED_TARGET_STATUS: Readonly<Record<OrderStatus, readonly UserRole[]>> = {
  PLACED: [],
  ACCEPTED: ["RESTAURANT", "ADMIN"],
  READY: ["RESTAURANT", "ADMIN"],
  PICKED_UP: ["RIDER", "RESTAURANT", "ADMIN"],
  DELIVERED: ["RIDER", "ADMIN"],
  CANCELLED: ["CUSTOMER", "RESTAURANT", "ADMIN"],
};

export function assertValidTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  actorRole: UserRole | "SYSTEM";
  paymentStatus: "PENDING" | "SUCCEEDED" | "FAILED";
  riderId: string | null;
}): void {
  const { from, to, actorRole, paymentStatus, riderId } = params;

  const allowedNext = LEGAL_TRANSITIONS[from] ?? [];
  if (!allowedNext.includes(to)) {
    throw Errors.conflict(
      "INVALID_TRANSITION",
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed_next: allowedNext }
    );
  }

  if (actorRole !== "SYSTEM") {
    const allowedRoles = ROLE_ALLOWED_TARGET_STATUS[to] ?? [];
    if (!allowedRoles.includes(actorRole)) {
      throw Errors.forbidden(
        "ROLE_TRANSITION_FORBIDDEN",
        `Role ${actorRole} cannot transition an order to ${to}`,
        { role: actorRole, to, allowed_roles: allowedRoles }
      );
    }
  }

  // M6 invariant: order may only be accepted after payment succeeds
  if (to === "ACCEPTED" && paymentStatus !== "SUCCEEDED") {
    throw Errors.conflict(
      "PAYMENT_REQUIRED",
      "Order cannot be accepted before payment has succeeded",
      { payment_status: paymentStatus }
    );
  }

  // Cancellation guard for READY orders: customer cannot cancel after food is prepared
  if (to === "CANCELLED" && from === "READY" && actorRole === "CUSTOMER") {
    throw Errors.forbidden(
      "CANCEL_NOT_ALLOWED",
      "Customers cannot cancel an order once the food is ready"
    );
  }

  // Pickup invariant: requires an assigned rider
  if (to === "PICKED_UP" && !riderId) {
    throw Errors.conflict(
      "NO_RIDER_ASSIGNED",
      "Order cannot be marked PICKED_UP before a rider is assigned"
    );
  }
}
