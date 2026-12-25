import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { Errors } from "./errors.js";

export type UserRole = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";

export interface AuthPayload {
  sub: string;       // User ID (or actor ID for eval tokens)
  role: UserRole;
  email?: string;
  name?: string;
  restaurant_id?: string;
  rider_id?: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthPayload;
}

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
}

export function verifyToken(token: string): AuthPayload {
  const decoded = jwt.verify(token, env.JWT_SECRET);
  if (typeof decoded !== "object" || decoded === null || !("sub" in decoded) || !("role" in decoded)) {
    throw Errors.unauthorized("INVALID_TOKEN", "Token payload is malformed");
  }
  return decoded as AuthPayload;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

function extractToken(req: Request): string | null {
  const authHeader = req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }
  // Support query param token for browser EventSource (SSE) connections
  const queryToken = typeof req.query.token === "string" ? req.query.token.trim() : "";
  if (queryToken.length > 0) return queryToken;
  return null;
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    next(Errors.unauthorized("MISSING_TOKEN", "Authorization Bearer token is required"));
    return;
  }
  try {
    (req as AuthenticatedRequest).auth = verifyToken(token);
    next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      next(Errors.unauthorized("TOKEN_EXPIRED", "Authentication token has expired"));
      return;
    }
    next(Errors.unauthorized("INVALID_TOKEN", "Invalid authentication token"));
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const auth = (req as AuthenticatedRequest).auth;
    if (!auth) {
      next(Errors.unauthorized());
      return;
    }
    if (!allowedRoles.includes(auth.role)) {
      next(
        Errors.forbidden(
          "ROLE_FORBIDDEN",
          `Role ${auth.role} is not permitted to perform this action`,
          { allowed_roles: allowedRoles }
        )
      );
      return;
    }
    next();
  };
}
