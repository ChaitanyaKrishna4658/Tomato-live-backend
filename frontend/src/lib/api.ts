export const DEFAULT_API_BASE =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/+$/, "") ||
  "https://tomato-live-backend-production-1282d3ea.up.railway.app";

export interface ApiResult<T = any> {
  ok: boolean;
  status: number;
  data: T & { error?: { code?: string; message?: string } };
  headers: Headers;
  latencyMs: number;
}

export async function apiCall<T = any>(
  baseUrl: string,
  path: string,
  options: RequestInit = {}
): Promise<ApiResult<T>> {
  const start = performance.now();
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${cleanBase}${path}`, options);
  const latencyMs = Math.round(performance.now() - start);
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { ok: res.ok, status: res.status, data, headers: res.headers, latencyMs };
}

export async function signWebhookHmac(secret: string, timestamp: number, rawBody: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
