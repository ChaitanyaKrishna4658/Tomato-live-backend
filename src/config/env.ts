import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string().min(8).default("tomato-live-dev-jwt-secret-change-in-prod"),
  JWT_EXPIRES_IN: z.string().default("24h"),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  ENABLE_EVAL_HOOKS: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_BASE_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(15),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),
  LOCATION_FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  GEMINI_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
