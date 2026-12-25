export interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  shortId: string;
  lat: number;
  lng: number;
}

export interface RestaurantActor {
  id: string;
  token: string;
  name: string;
  lat: number;
  lng: number;
}

export interface CustomerActor {
  id: string;
  token: string;
}

export interface OrderData {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  idempotency_key: string;
  status: "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";
  payment_status: "PENDING" | "SUCCEEDED" | "FAILED";
  dispatch_status: "NONE" | "SEARCHING" | "OFFERED" | "ASSIGNED" | "FAILED";
  total: number;
  surge_multiplier: number;
  delivery_lat: number;
  delivery_lng: number;
  eta_seconds: number | null;
}

export interface OfferData {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  distance_km: number;
  is_batch_offer?: boolean;
  expires_at: string;
  rider: RiderActor;
}

export interface RaceLaneResult {
  lane: number;
  status: number;
  code: string;
  latencyMs: number;
  won: boolean;
}

export interface EtaPoint {
  time: string;
  etaSeconds: number;
}

export interface PingLatencyPoint {
  tick: string;
  ms: number;
}

export interface LogItem {
  id: string;
  time: string;
  tag: string;
  message: string;
  kind: "info" | "ok" | "warn" | "err";
}

export interface HealthData {
  status: string;
  db: string;
  eval_hooks_enabled: boolean;
  dispatch_queue: {
    queued_jobs: number;
    active_workers: number;
    processed_count: number;
    avg_latency_ms: number;
  };
  locations: {
    tracked_riders: number;
    online_riders: number;
    total_pings_processed: number;
  };
  realtime: {
    active_sse_connections: number;
    total_events_sent: number;
  };
}

export interface SupportMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  status?: string;
  delayCategory?: string;
  isDelayed?: boolean;
  provider?: string;
  tools?: string[];
}
