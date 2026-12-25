import type { GeoPoint } from "./geo.js";
import { round2, round3 } from "./geo.js";

export interface SerializedOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  idempotency_key: string;
  status: string;
  payment_status: string;
  dispatch_status: string;
  subtotal: number;
  surge_multiplier: number;
  total: number;
  items: unknown;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  batch_group_id: string | null;
  delay_reason: string | null;
  cancel_reason: string | null;
  estimated_prep_minutes: number;
  eta_seconds: number | null;
  dispatch_attempts: number;
  rider_location?: (GeoPoint & { heading: number | null; speed_mps: number | null; updated_at: string }) | null;
  restaurant?: { id: string; name: string; lat: number; lng: number; address: string };
  timeline?: Array<{
    id: string;
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_role: string | null;
    message: string | null;
    created_at: string;
  }>;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

type OrderRecordLike = {
  id: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
  idempotencyKey: string;
  status: string;
  paymentStatus: string;
  dispatchStatus: string;
  subtotal: number;
  surgeMultiplier: number;
  total: number;
  items: unknown;
  deliveryLat: number;
  deliveryLng: number;
  deliveryAddress: string | null;
  batchGroupId: string | null;
  delayReason: string | null;
  cancelReason: string | null;
  estimatedPrepMinutes: number;
  etaSeconds: number | null;
  dispatchAttempts: number;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  restaurant?: { id: string; name: string; lat: number; lng: number; address: string };
  events?: Array<{
    id: string;
    eventType: string;
    fromStatus: string | null;
    toStatus: string | null;
    actorRole: string | null;
    message: string | null;
    createdAt: Date;
  }>;
};

export function serializeOrder(
  order: OrderRecordLike,
  extras?: {
    etaSeconds?: number | null;
    riderLocation?: (GeoPoint & { heading: number | null; speed_mps: number | null; updated_at: string }) | null;
  }
): SerializedOrder {
  const result: SerializedOrder = {
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    idempotency_key: order.idempotencyKey,
    status: order.status,
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    subtotal: round2(order.subtotal),
    surge_multiplier: round2(order.surgeMultiplier),
    total: round2(order.total),
    items: order.items,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    delivery_address: order.deliveryAddress,
    batch_group_id: order.batchGroupId,
    delay_reason: order.delayReason,
    cancel_reason: order.cancelReason,
    estimated_prep_minutes: order.estimatedPrepMinutes,
    eta_seconds: extras?.etaSeconds !== undefined ? extras.etaSeconds : order.etaSeconds,
    dispatch_attempts: order.dispatchAttempts,
    accepted_at: order.acceptedAt ? order.acceptedAt.toISOString() : null,
    ready_at: order.readyAt ? order.readyAt.toISOString() : null,
    assigned_at: order.assignedAt ? order.assignedAt.toISOString() : null,
    picked_up_at: order.pickedUpAt ? order.pickedUpAt.toISOString() : null,
    delivered_at: order.deliveredAt ? order.deliveredAt.toISOString() : null,
    cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };

  if (extras?.riderLocation !== undefined) {
    result.rider_location = extras.riderLocation;
  }

  if (order.restaurant) {
    result.restaurant = {
      id: order.restaurant.id,
      name: order.restaurant.name,
      lat: order.restaurant.lat,
      lng: order.restaurant.lng,
      address: order.restaurant.address,
    };
  }

  if (order.events) {
    result.timeline = order.events.map((e) => ({
      id: e.id,
      event_type: e.eventType,
      from_status: e.fromStatus,
      to_status: e.toStatus,
      actor_role: e.actorRole,
      message: e.message,
      created_at: e.createdAt.toISOString(),
    }));
  }

  return result;
}

export function serializeOffer(offer: {
  id: string;
  orderId: string;
  riderId: string;
  status: string;
  distanceKm: number;
  isBatchOffer: boolean;
  batchGroupId: string | null;
  offeredAt: Date;
  expiresAt: Date;
  respondedAt: Date | null;
}) {
  return {
    offer_id: offer.id,
    order_id: offer.orderId,
    rider_id: offer.riderId,
    status: offer.status,
    distance_km: round3(offer.distanceKm),
    is_batch_offer: offer.isBatchOffer,
    batch_group_id: offer.batchGroupId,
    offered_at: offer.offeredAt.toISOString(),
    expires_at: offer.expiresAt.toISOString(),
    responded_at: offer.respondedAt ? offer.respondedAt.toISOString() : null,
  };
}
