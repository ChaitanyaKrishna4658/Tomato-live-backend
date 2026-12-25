import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import crypto from "node:crypto";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  badRequest: (code: string, message: string, details?: unknown) =>
    new AppError(400, code, message, details),
  unauthorized: (code = "UNAUTHORIZED", message = "Authentication required", details?: unknown) =>
    new AppError(401, code, message, details),
  forbidden: (code = "FORBIDDEN", message = "Insufficient permissions", details?: unknown) =>
    new AppError(403, code, message, details),
  notFound: (code = "NOT_FOUND", message = "Resource not found", details?: unknown) =>
    new AppError(404, code, message, details),
  conflict: (code: string, message: string, details?: unknown) =>
    new AppError(409, code, message, details),
  tooManyRequests: (message = "Too many requests, please try again later") =>
    new AppError(429, "RATE_LIMITED", message),
  internal: (message = "Internal server error", details?: unknown) =>
    new AppError(500, "INTERNAL_ERROR", message, details),
};

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header("x-request-id");
  const requestId = incoming && incoming.trim().length > 0 ? incoming.trim() : crypto.randomUUID();
  (req as Request & { requestId?: string }).requestId = requestId;
  res.setHeader("x-request-id", requestId);
  next();
}

export function getRequestId(req: Request): string {
  return (req as Request & { requestId?: string }).requestId ?? "unknown";
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = getRequestId(req);

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        request_id: requestId,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
        request_id: requestId,
      },
    });
    return;
  }

  // Handle malformed JSON bodies from Express body parser
  if (err && typeof err === "object" && "type" in err && (err as { type?: string }).type === "entity.parse.failed") {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Malformed JSON request body",
        request_id: requestId,
      },
    });
    return;
  }

  // Handle Prisma known request errors cleanly without importing generated client types
  if (err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string") {
    const prismaErr = err as { code: string; meta?: Record<string, unknown> };
    if (prismaErr.code === "P2002") {
      res.status(409).json({
        error: {
          code: "UNIQUE_CONFLICT",
          message: "A record with the same unique identifier already exists",
          details: prismaErr.meta,
          request_id: requestId,
        },
      });
      return;
    }
    if (prismaErr.code === "P2025") {
      res.status(404).json({
        error: {
          code: "NOT_FOUND",
          message: "Requested record was not found",
          request_id: requestId,
        },
      });
      return;
    }
  }

  console.error(`[ERROR] request_id=${requestId}`, err);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred",
      request_id: requestId,
    },
  });
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: "ROUTE_NOT_FOUND",
      message: `Route ${req.method} ${req.originalUrl} not found`,
      request_id: getRequestId(req),
    },
  });
}
