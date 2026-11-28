/**
 * Shared WORKER_TOKEN check for the box worker. Never log the token.
 */
import crypto from "crypto";

export function workerTokenConfigured() {
  return Boolean((process.env.WORKER_TOKEN || "").trim());
}

export function workerAuthorized(req) {
  const token = (process.env.WORKER_TOKEN || "").trim();
  if (!token) return false;
  const hdr = String(req.headers.authorization || "");
  const bearer = hdr.toLowerCase().startsWith("bearer ") ? hdr.slice(7).trim() : "";
  const alt = String(req.headers["x-worker-token"] || "").trim();
  const got = bearer || alt;
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
