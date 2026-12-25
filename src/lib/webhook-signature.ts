import crypto from "node:crypto";

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

/**
 * Parse X-Signature header in format: t=<unix seconds>,v1=<hex hmac>
 */
export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || typeof header !== "string") return null;

  const parts = header.split(",").map((p) => p.trim());
  let timestampStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") timestampStr = val;
    if (key === "v1") v1 = val;
  }

  if (!timestampStr || !v1 || !/^\d+$/.test(timestampStr) || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    return null;
  }

  return {
    timestamp: Number.parseInt(timestampStr, 10),
    v1: v1.toLowerCase(),
  };
}

/**
 * Compute expected HMAC-SHA256 hex signature: HMAC-SHA256(secret, "<t>.<rawBody>")
 */
export function computeWebhookSignature(secret: string, timestamp: number, rawBody: Buffer | string): string {
  const payload = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody])
    : Buffer.from(`${timestamp}.${rawBody}`, "utf8");
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: "MISSING_HEADER" | "MALFORMED_HEADER" | "TIMESTAMP_OUT_OF_RANGE" | "SIGNATURE_MISMATCH";
  timestamp?: number;
}

/**
 * Verify webhook HMAC signature with constant-time comparison and replay window protection.
 */
export function verifyWebhookSignature(params: {
  header: string | undefined;
  rawBody: Buffer | string;
  secret: string;
  toleranceSeconds: number;
  nowUnixSeconds?: number;
}): VerifyWebhookResult {
  const { header, rawBody, secret, toleranceSeconds, nowUnixSeconds = Math.floor(Date.now() / 1000) } = params;

  if (!header) {
    return { valid: false, reason: "MISSING_HEADER" };
  }

  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return { valid: false, reason: "MALFORMED_HEADER" };
  }

  if (Math.abs(nowUnixSeconds - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, reason: "TIMESTAMP_OUT_OF_RANGE", timestamp: parsed.timestamp };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const providedBuf = Buffer.from(parsed.v1, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH", timestamp: parsed.timestamp };
  }

  return { valid: true, timestamp: parsed.timestamp };
}
