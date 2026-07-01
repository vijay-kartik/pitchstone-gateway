import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { config } from "../config.js";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractKey(headers: IncomingHttpHeaders): string | undefined {
  const header = headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  const apiKeyHeader = headers["x-api-key"];
  if (typeof apiKeyHeader === "string") return apiKeyHeader.trim();
  return undefined;
}

/**
 * Shared by the Express auth middleware and the raw `upgrade` handler —
 * WebSocket upgrades bypass Express entirely, so both paths need this.
 */
export function isValidApiKey(headers: IncomingHttpHeaders): boolean {
  const presented = extractKey(headers);
  return !!presented && config.GATEWAY_API_KEYS.some((key) => safeEqual(key, presented));
}

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isValidApiKey(req.headers)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  next();
}
