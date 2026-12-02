import type { Request, Response, NextFunction } from "express";

// Simple fixed-window limiter, in-memory. Fine for a single instance.
// For multi-instance deployments, move this to Redis (INCR + EXPIRE) instead.

interface Bucket {
  count: number;
  windowStart: number;
}

const WINDOW_MS = 60_000; // 1 minute window

// Each limiter keeps its own buckets, so (for example) report submissions
// don't eat into someone's search budget.
export function createRateLimiter(maxRequestsPerWindow: number, message: string) {
  const buckets = new Map<string, Bucket>();

  // Periodic cleanup so the map doesn't grow forever on a long-running process.
  setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of buckets.entries()) {
      if (now - bucket.windowStart > WINDOW_MS * 5) buckets.delete(ip);
    }
  }, WINDOW_MS * 5).unref();

  return function rateLimit(req: Request, res: Response, next: NextFunction): void {
    const ip = req.ip ?? "unknown";
    const now = Date.now();
    const bucket = buckets.get(ip);

    if (!bucket || now - bucket.windowStart > WINDOW_MS) {
      buckets.set(ip, { count: 1, windowStart: now });
      next();
      return;
    }

    if (bucket.count >= maxRequestsPerWindow) {
      res.status(429).json({ error: message });
      return;
    }

    bucket.count += 1;
    next();
  };
}

// 12/min: generous for real use, tight enough to block scripted abuse.
export const rateLimit = createRateLimiter(12, "Too many requests. Please wait a minute before searching again.");

// Reports don't call the AI, but each one writes to disk, can post to the
// webhook, and clears cached results, so they get their own small budget.
export const reportRateLimit = createRateLimiter(5, "Too many reports. Please wait a minute and try again.");
