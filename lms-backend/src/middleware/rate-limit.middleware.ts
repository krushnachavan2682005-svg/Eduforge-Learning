import { createHash } from "crypto";
import { FastifyReply, FastifyRequest } from "fastify";
import { redis } from "../config/redis_client";
import { getAuthConfig } from "../modules/auth/auth.config";

export interface RateLimitStoreResult {
  count: number;
  ttlMs: number;
}

export interface RedisLikeClient {
  isOpen?: boolean;
  incr: (key: string) => Promise<number>;
  pTTL: (key: string) => Promise<number>;
  pExpire: (key: string, ms: number) => Promise<unknown>;
}

export interface RateLimitOptions {
  keyPrefix: string;
  resolveLimits: () => { max: number; windowMs: number };
  message?: string;
  redisClient?: RedisLikeClient;
  includeEmailKey?: boolean;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

const MAX_MEMORY_ENTRIES = 10000;

export class InMemoryRateLimitFallback {
  private readonly buckets = new Map<string, MemoryBucket>();

  increment(key: string, windowMs: number, now = Date.now()): RateLimitStoreResult {
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.pruneIfNeeded(now);
      const resetAt = now + windowMs;
      this.buckets.set(key, { count: 1, resetAt });
      return { count: 1, ttlMs: windowMs };
    }

    existing.count += 1;
    return {
      count: existing.count,
      ttlMs: Math.max(1, existing.resetAt - now),
    };
  }

  clear(): void {
    this.buckets.clear();
  }

  private pruneIfNeeded(now: number): void {
    if (this.buckets.size < MAX_MEMORY_ENTRIES) {
      return;
    }

    for (const [bucketKey, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(bucketKey);
      }
    }

    while (this.buckets.size >= MAX_MEMORY_ENTRIES) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }
}

export const defaultMemoryRateLimitFallback = new InMemoryRateLimitFallback();

async function incrementBucket(
  key: string,
  windowMs: number,
  redisClient: RedisLikeClient,
  fallback: InMemoryRateLimitFallback,
): Promise<RateLimitStoreResult> {
  try {
    if (redisClient && redisClient.isOpen !== false) {
      const count = await redisClient.incr(key);
      let ttlMs = await redisClient.pTTL(key);
      if (count === 1 || ttlMs < 0) {
        await redisClient.pExpire(key, windowMs);
        ttlMs = windowMs;
      }
      return { count, ttlMs: Math.max(1, ttlMs) };
    }
  } catch (error) {
    console.warn(`[RateLimit] Redis error for key "${key}", using memory fallback`, error);
  }

  return fallback.increment(key, windowMs);
}

function hashEmailIdentifier(email: string): string {
  return createHash("sha256")
    .update(email.trim().toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function createRateLimiter(
  options: RateLimitOptions,
  fallback: InMemoryRateLimitFallback = defaultMemoryRateLimitFallback,
) {
  const client = options.redisClient ?? (redis as unknown as RedisLikeClient);
  const message =
    options.message ||
    "Too many requests. Please try again later.";
  const includeEmailKey = options.includeEmailKey !== false;

  return async function rateLimitPreValidation(
    req: FastifyRequest,
    reply: FastifyReply,
  ) {
    const { max, windowMs } = options.resolveLimits();
    const clientIp = req.ip || "unknown";
    const keys = [`ratelimit:${options.keyPrefix}:ip:${clientIp}`];

    if (includeEmailKey && req.body && typeof req.body === "object") {
      const rawEmail = (req.body as { email?: unknown }).email;
      if (typeof rawEmail === "string" && rawEmail.trim()) {
        keys.push(
          `ratelimit:${options.keyPrefix}:email:${hashEmailIdentifier(rawEmail)}`,
        );
      }
    }

    let highestCount = 0;
    let maxTtlMs = windowMs;

    for (const key of keys) {
      const result = await incrementBucket(key, windowMs, client, fallback);
      if (result.count > highestCount) {
        highestCount = result.count;
      }
      if (result.ttlMs > maxTtlMs) {
        maxTtlMs = result.ttlMs;
      }

      if (result.count > max) {
        const retryAfterSeconds = Math.max(1, Math.ceil(result.ttlMs / 1000));
        reply.header("Retry-After", String(retryAfterSeconds));
        reply.header("X-RateLimit-Limit", String(max));
        reply.header("X-RateLimit-Remaining", "0");
        reply.header(
          "X-RateLimit-Reset",
          String(Math.ceil((Date.now() + result.ttlMs) / 1000)),
        );
        return reply.code(429).send({
          success: false,
          message,
        });
      }
    }

    reply.header("X-RateLimit-Limit", String(max));
    reply.header(
      "X-RateLimit-Remaining",
      String(Math.max(0, max - highestCount)),
    );
    reply.header(
      "X-RateLimit-Reset",
      String(Math.ceil((Date.now() + maxTtlMs) / 1000)),
    );
  };
}

export const registerRateLimit = createRateLimiter({
  keyPrefix: "auth:register",
  resolveLimits: () => {
    const config = getAuthConfig();
    return {
      max: config.registrationRateLimitMax,
      windowMs: config.registrationRateLimitWindowMs,
    };
  },
  message: "Too many registration attempts. Please try again later.",
});

export const loginRateLimit = createRateLimiter({
  keyPrefix: "auth:login",
  resolveLimits: () => {
    const config = getAuthConfig();
    return {
      max: config.loginRateLimitMax,
      windowMs: config.loginRateLimitWindowMs,
    };
  },
  message: "Too many login attempts. Please try again later.",
});
