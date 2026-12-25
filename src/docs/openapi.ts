import { Router } from "express";
import swaggerUi from "swagger-ui-express";

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description:
      "Order dispatch, high-frequency rider location tracking, live SSE streaming, signed payment webhooks, and grounded AI support backend.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
      },
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        properties: {
          error: {
            type: "object",
            properties: {
              code: { type: "string", example: "INVALID_TRANSITION" },
              message: { type: "string", example: "Cannot transition order from DELIVERED to PLACED" },
              details: { type: "object", nullable: true },
              request_id: { type: "string" },
            },
            required: ["code", "message", "request_id"],
          },
        },
      },
      Order: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          customer_id: { type: "string", format: "uuid" },
          restaurant_id: { type: "string", format: "uuid" },
          rider_id: { type: "string", format: "uuid", nullable: true },
          idempotency_key: { type: "string" },
          status: {
            type: "string",
            enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
          },
          payment_status: { type: "string", enum: ["PENDING", "SUCCEEDED", "FAILED"] },
          dispatch_status: { type: "string", enum: ["NONE", "SEARCHING", "OFFERED", "ASSIGNED", "FAILED"] },
          subtotal: { type: "number" },
          surge_multiplier: { type: "number" },
          total: { type: "number" },
          eta_seconds: { type: "integer", nullable: true },
          batch_group_id: { type: "string", nullable: true },
          delay_reason: { type: "string", nullable: true },
          delivery_lat: { type: "number" },
          delivery_lng: { type: "number" },
          items: { type: "array", items: { type: "object" } },
          rider_location: {
            type: "object",
            nullable: true,
            properties: {
              lat: { type: "number" },
              lng: { type: "number" },
              heading: { type: "number", nullable: true },
              speed_mps: { type: "number", nullable: true },
              updated_at: { type: "string", format: "date-time" },
            },
          },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
        required: ["id", "status", "total"],
      },
    },
  },
  paths: {
    "/health": {
      get: {
        tags: ["System"],
        summary: "Health check and live subsystem stats",
        responses: { "200": { description: "Service healthy" } },
      },
    },
    "/api/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Register customer, restaurant, or rider account",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password", "name"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 6 },
                  name: { type: "string" },
                  role: { type: "string", enum: ["CUSTOMER", "RESTAURANT", "RIDER"], default: "CUSTOMER" },
                  lat: { type: "number" },
                  lng: { type: "number" },
                  rider_capacity: { type: "integer", default: 2 },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "User created with JWT" },
          "409": { description: "Email already exists" },
        },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Login and obtain JWT token",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Authenticated" },
          "401": { description: "Invalid credentials" },
        },
      },
    },
    "/api/auth/me": {
      get: {
        tags: ["Auth"],
        summary: "Inspect current JWT identity",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Current user payload" } },
      },
    },
    "/api/orders": {
      get: {
        tags: ["Orders"],
        summary: "List orders visible to the authenticated role",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Orders list" } },
      },
      post: {
        tags: ["Orders"],
        summary: "Create order idempotently",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["restaurant_id"],
                properties: {
                  restaurant_id: { type: "string", format: "uuid" },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        quantity: { type: "integer", default: 1 },
                        price: { type: "number" },
                      },
                    },
                  },
                  total: { type: "number" },
                  delivery_lat: { type: "number" },
                  delivery_lng: { type: "number" },
                  delivery_address: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Order created",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
          },
          "200": { description: "Idempotent replay of existing order" },
          "400": { description: "Missing Idempotency-Key or validation error" },
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        tags: ["Orders"],
        summary: "Get order details with live rider location and ETA",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          "200": {
            description: "Order details",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
          },
          "404": { description: "Order not found" },
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        tags: ["Orders"],
        summary: "Transition order state (triggers async dispatch on READY)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: { type: "string", enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
                  reason: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Updated order" },
          "403": { description: "Role not permitted for transition" },
          "409": { description: "Illegal state transition or payment required" },
        },
      },
    },
    "/api/orders/{id}/track": {
      get: {
        tags: ["Realtime"],
        summary: "Subscribe to live order tracking via Server-Sent Events (SSE)",
        description:
          "Streams events: `snapshot`, `status`, `dispatch`, and `location` (with updated `eta_seconds`). Accepts Bearer header or `?token=<jwt>` query param.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "token", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "SSE event stream (text/event-stream)",
          },
        },
      },
    },
    "/api/riders/nearby": {
      get: {
        tags: ["Riders"],
        summary: "Query nearest online riders within radius",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "lat", in: "query", required: true, schema: { type: "number" } },
          { name: "lng", in: "query", required: true, schema: { type: "number" } },
          { name: "radius_km", in: "query", required: false, schema: { type: "number", default: 5 } },
        ],
        responses: { "200": { description: "Nearby riders sorted by distance" } },
      },
    },
    "/api/riders/{id}": {
      get: {
        tags: ["Riders"],
        summary: "Get rider profile, capacity, and live online status",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: { "200": { description: "Rider details" } },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        tags: ["Riders"],
        summary: "Ingest high-frequency rider GPS ping (every 5s)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lat", "lng"],
                properties: {
                  lat: { type: "number" },
                  lng: { type: "number" },
                  heading: { type: "number" },
                  speed_mps: { type: "number" },
                },
              },
            },
          },
        },
        responses: { "200": { description: "Ping accepted and broadcast to active order trackers" } },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        tags: ["Dispatch"],
        summary: "List active pending dispatch offers for a rider",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: { "200": { description: "Active offers list" } },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        tags: ["Dispatch"],
        summary: "Atomically accept a dispatch offer (enforces 30s TTL, zero double-assignment, rider capacity)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "offerId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
        ],
        responses: {
          "200": { description: "Offer accepted and order assigned" },
          "409": { description: "Offer expired, order already assigned, or rider at capacity" },
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/reject": {
      post: {
        tags: ["Dispatch"],
        summary: "Reject a dispatch offer and trigger immediate re-dispatch",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "offerId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
        ],
        responses: { "200": { description: "Offer rejected" } },
      },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Signed idempotent payment provider webhook",
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            description: "Format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>",
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "type", "data"],
                properties: {
                  id: { type: "string" },
                  type: { type: "string", enum: ["payment.succeeded", "payment.failed"] },
                  data: {
                    type: "object",
                    required: ["order_id", "amount"],
                    properties: {
                      order_id: { type: "string", format: "uuid" },
                      amount: { type: "number" },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Processed (or idempotent duplicate)" },
          "401": { description: "Invalid signature or replay timestamp outside window" },
        },
      },
    },
    "/api/support/ask": {
      post: {
        tags: ["AI Support"],
        summary: "Ask grounded AI support about an order (uses real tool calls)",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["order_id", "question"],
                properties: {
                  order_id: { type: "string", format: "uuid" },
                  question: { type: "string", example: "Where is my order and why is it late?" },
                },
              },
            },
          },
        },
        responses: { "200": { description: "Grounded answer with tool call traces and delay classification" } },
      },
    },
    "/api/ops/delays": {
      get: {
        tags: ["Ops"],
        summary: "Classified delay breakdown across active orders (admin)",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Delay classification report" } },
      },
    },
    "/api/ops/metrics": {
      get: {
        tags: ["Ops"],
        summary: "Live surge, dispatch queue, location store, and SSE metrics (admin)",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Metrics snapshot" } },
      },
    },
    "/api/eval/actors": {
      post: {
        tags: ["Eval"],
        summary: "Seed evaluation riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["near"],
                properties: {
                  riders: { type: "integer", default: 0 },
                  restaurants: { type: "integer", default: 0 },
                  customers: { type: "integer", default: 0 },
                  near: {
                    type: "object",
                    required: ["lat", "lng"],
                    properties: {
                      lat: { type: "number" },
                      lng: { type: "number" },
                    },
                  },
                  rider_capacity: { type: "integer", default: 2 },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Seeded actor IDs and tokens" },
          "404": { description: "Eval hooks disabled" },
        },
      },
    },
  },
};

export const docsRouter = Router();
docsRouter.get("/openapi.json", (_req, res) => {
  res.json(openApiSpec);
});
docsRouter.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiSpec, { explorer: true }));
