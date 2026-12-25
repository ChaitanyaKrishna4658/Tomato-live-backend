import type { Response } from "express";

export type TrackingEventType =
  | "snapshot"
  | "status"
  | "location"
  | "dispatch"
  | "eta_update";

interface Subscriber {
  id: string;
  res: Response;
}

/**
 * In-memory SSE pub/sub hub keyed by order_id.
 * Also maps rider_id -> active order_ids so GPS pings push live updates in O(active_orders_of_rider).
 */
class RealtimeHub {
  private readonly orderSubscribers = new Map<string, Map<string, Subscriber>>();
  private readonly riderOrders = new Map<string, Set<string>>();
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private totalEventsSent = 0;
  private nextSubId = 1;

  startKeepalive(): void {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      for (const subs of this.orderSubscribers.values()) {
        for (const sub of subs.values()) {
          try {
            sub.res.write(`: keepalive ${Date.now()}\n\n`);
          } catch {
            // Socket will clean up via close listener
          }
        }
      }
    }, 15000);
    this.keepaliveTimer.unref();
  }

  stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  subscribe(orderId: string, res: Response): () => void {
    const subId = `sub_${this.nextSubId++}`;
    let subs = this.orderSubscribers.get(orderId);
    if (!subs) {
      subs = new Map<string, Subscriber>();
      this.orderSubscribers.set(orderId, subs);
    }
    subs.set(subId, { id: subId, res });

    return () => {
      const channel = this.orderSubscribers.get(orderId);
      if (channel) {
        channel.delete(subId);
        if (channel.size === 0) {
          this.orderSubscribers.delete(orderId);
        }
      }
    };
  }

  bindRiderToOrder(riderId: string, orderId: string): void {
    let orders = this.riderOrders.get(riderId);
    if (!orders) {
      orders = new Set<string>();
      this.riderOrders.set(riderId, orders);
    }
    orders.add(orderId);
  }

  unbindRiderFromOrder(riderId: string, orderId: string): void {
    const orders = this.riderOrders.get(riderId);
    if (!orders) return;
    orders.delete(orderId);
    if (orders.size === 0) {
      this.riderOrders.delete(riderId);
    }
  }

  getActiveOrdersForRider(riderId: string): string[] {
    const orders = this.riderOrders.get(riderId);
    return orders ? Array.from(orders) : [];
  }

  publish(orderId: string, event: TrackingEventType, data: Record<string, unknown>): number {
    const subs = this.orderSubscribers.get(orderId);
    if (!subs || subs.size === 0) return 0;

    const payload = `event: ${event}\ndata: ${JSON.stringify({
      event,
      order_id: orderId,
      timestamp: new Date().toISOString(),
      ...data,
    })}\n\n`;

    let delivered = 0;
    for (const [subId, sub] of subs.entries()) {
      try {
        sub.res.write(payload);
        delivered += 1;
        this.totalEventsSent += 1;
      } catch {
        subs.delete(subId);
      }
    }
    if (subs.size === 0) {
      this.orderSubscribers.delete(orderId);
    }
    return delivered;
  }

  getStats() {
    let activeConnections = 0;
    for (const subs of this.orderSubscribers.values()) {
      activeConnections += subs.size;
    }
    return {
      active_sse_connections: activeConnections,
      subscribed_orders: this.orderSubscribers.size,
      tracked_rider_assignments: this.riderOrders.size,
      total_events_sent: this.totalEventsSent,
    };
  }
}

export const realtimeHub = new RealtimeHub();
