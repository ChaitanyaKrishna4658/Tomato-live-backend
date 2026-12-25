import { Router, raw } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { Errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { verifyWebhookSignature } from "../../lib/webhook-signature.js";
import { realtimeHub } from "../realtime/realtime.hub.js";

const webhookEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});

export const paymentRouter = Router();

/**
 * POST /api/payments/webhook
 *
 * Uses route-level express.raw() to preserve exact request bytes for HMAC-SHA256 verification.
 * Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *
 * Protections:
 * - Rejects missing/malformed signatures (401)
 * - Rejects replayed/expired timestamps outside tolerance window (401)
 * - Constant-time HMAC comparison via crypto.timingSafeEqual (401)
 * - Idempotent processing via UNIQUE event_id constraint in payment_events table
 * - Only accepts the order (PLACED -> ACCEPTED) after verified payment.succeeded
 */
paymentRouter.post(
  "/webhook",
  raw({ type: "*/*", limit: "1mb" }),
  async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === "string"
          ? Buffer.from(req.body, "utf8")
          : Buffer.from(JSON.stringify(req.body ?? {}), "utf8");

      const signatureHeader = req.header("x-signature");
      const verification = verifyWebhookSignature({
        header: signatureHeader,
        rawBody,
        secret: env.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      });

      if (!verification.valid) {
        logger.warn("Rejected payment webhook signature", { reason: verification.reason });
        throw Errors.unauthorized(
          verification.reason === "TIMESTAMP_OUT_OF_RANGE"
            ? "WEBHOOK_REPLAY_DETECTED"
            : "INVALID_WEBHOOK_SIGNATURE",
          `Webhook signature verification failed: ${verification.reason}`
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody.toString("utf8"));
      } catch {
        throw Errors.badRequest("INVALID_JSON", "Webhook body must be valid JSON");
      }

      const event = webhookEventSchema.parse(parsedJson);

      const outcome = await prisma.$transaction(async (tx) => {
        const order = await tx.order.findUnique({
          where: { id: event.data.order_id },
        });
        if (!order) {
          throw Errors.notFound("ORDER_NOT_FOUND", `Order ${event.data.order_id} not found`);
        }

        // Idempotency check: check if this webhook event ID was already processed
        const existingEvent = await tx.paymentEvent.findUnique({
          where: { eventId: event.id },
        });
        if (existingEvent) {
          return { duplicate: true, orderId: order.id, status: order.status, paymentStatus: order.paymentStatus };
        }

        // Validate amount on succeeded payment (allow <= 0.01 rounding tolerance)
        if (event.type === "payment.succeeded" && Math.abs(event.data.amount - order.total) > 0.01) {
          throw Errors.badRequest(
            "PAYMENT_AMOUNT_MISMATCH",
            `Payment amount ${event.data.amount} does not match order total ${order.total}`,
            { expected: order.total, received: event.data.amount }
          );
        }

        // Record event atomically (UNIQUE event_id prevents concurrent webhook race)
        await tx.paymentEvent.create({
          data: {
            eventId: event.id,
            orderId: order.id,
            eventType: event.type,
            amount: event.data.amount,
            signature: signatureHeader ?? "",
            rawPayload: parsedJson as object,
          },
        });

        const now = new Date();
        let nextStatus = order.status;
        let nextPaymentStatus = order.paymentStatus;

        if (event.type === "payment.succeeded") {
          nextPaymentStatus = "SUCCEEDED";
          if (order.status === "PLACED") {
            nextStatus = "ACCEPTED";
            await tx.order.update({
              where: { id: order.id },
              data: {
                paymentStatus: "SUCCEEDED",
                status: "ACCEPTED",
                acceptedAt: now,
              },
            });
            await tx.orderEvent.create({
              data: {
                orderId: order.id,
                eventType: "PAYMENT_SUCCEEDED",
                fromStatus: "PLACED",
                toStatus: "ACCEPTED",
                actorRole: "SYSTEM",
                message: `Payment succeeded (${event.data.amount}); order automatically accepted`,
                metadata: { event_id: event.id, amount: event.data.amount },
              },
            });
          } else {
            await tx.order.update({
              where: { id: order.id },
              data: { paymentStatus: "SUCCEEDED" },
            });
          }
        } else {
          nextPaymentStatus = "FAILED";
          await tx.order.update({
            where: { id: order.id },
            data: { paymentStatus: "FAILED" },
          });
          await tx.orderEvent.create({
            data: {
              orderId: order.id,
              eventType: "PAYMENT_FAILED",
              fromStatus: order.status,
              toStatus: order.status,
              actorRole: "SYSTEM",
              message: `Payment failed (${event.data.amount})`,
              metadata: { event_id: event.id, amount: event.data.amount },
            },
          });
        }

        return {
          duplicate: false,
          orderId: order.id,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          previousStatus: order.status,
        };
      });

      if (!outcome.duplicate && outcome.status === "ACCEPTED" && outcome.previousStatus === "PLACED") {
        realtimeHub.publish(outcome.orderId, "status", {
          from_status: "PLACED",
          status: "ACCEPTED",
          payment_status: "SUCCEEDED",
        });
      }

      res.status(200).json({
        received: true,
        duplicate: outcome.duplicate,
        event_id: event.id,
        order_id: outcome.orderId,
        order_status: outcome.status,
        payment_status: outcome.paymentStatus,
      });
    } catch (err) {
      // Handle rare concurrent P2002 race on payment_events.event_id as idempotent duplicate
      if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "P2002") {
        res.status(200).json({ received: true, duplicate: true });
        return;
      }
      next(err);
    }
  }
);
