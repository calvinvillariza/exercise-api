import { Request } from "express";
import rateLimit, { ipKeyGenerator, MemoryStore } from "express-rate-limit";

export const HOUR_MS = 60 * 60_000;

/** Demo requests one visitor may send per hour. */
export const VISITOR_LIMIT = 5;
/** Demo requests accepted per UTC day from everyone together. Protects the
 * org's small data storage even if many IPs are used. */
export const DAILY_LIMIT = 20;

const minutesUntil = (date: Date | undefined) =>
  Math.max(1, Math.ceil(((date?.getTime() ?? 0) - Date.now()) / 60_000));

/** Must match between the limiter and getVisitorLimit, or the count shown to
 * visitors would be read from the wrong bucket. */
export const visitorKey = (req: Request) => ipKeyGenerator(req.ip ?? "unknown");

/** Every search uses up daily API quota, so searches get a tighter limit than
 * the general one in app.ts. The unfiltered list is cached, so it's exempt. */
export const searchLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.query.company === undefined,
  message: {
    error: "search_limit",
    message: "You can search 10 times per minute. Please wait a moment.",
  },
});

const visitorStore = new MemoryStore();

export const createLeadLimiter = rateLimit({
  store: visitorStore,
  windowMs: HOUR_MS,
  limit: VISITOR_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: visitorKey,
  handler: async (req, res) => {
    const visitor = await getVisitorLimit(req);

    res.status(429).json({
      error: "visitor_limit",
      message: `You can send ${VISITOR_LIMIT} demo requests per hour. Try again in ${minutesUntil(new Date(visitor.resetsAt ?? 0))} minute(s).`,
      limits: { visitor },
    });
  },
});

/** Resets one visitor may do per hour. */
export const RESET_LIMIT = 5;

/** Reset is open to everyone, so a full demo never leaves visitors stuck. It
 * also gives back the limits above, so without its own limit a script could
 * loop create + reset and use up the daily API quota. A reset doesn't restore
 * this one. */
export const resetLimiter = rateLimit({
  windowMs: HOUR_MS,
  limit: RESET_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: visitorKey,
  handler: async (req, res) => {
    const info = await resetLimiter.getKey(visitorKey(req));

    res.status(429).json({
      error: "reset_limit",
      message: `You can reset the demo ${RESET_LIMIT} times per hour. Try again in ${minutesUntil(info?.resetTime)} minute(s).`,
    });
  },
});

/** This visitor's remaining demo requests. Reading it doesn't use one up. */
export const getVisitorLimit = async (req: Request) => {
  const info = await createLeadLimiter.getKey(visitorKey(req));
  const active =
    info?.resetTime && info.resetTime.getTime() > Date.now() ? info : undefined;

  return {
    max: VISITOR_LIMIT,
    remaining: Math.max(0, VISITOR_LIMIT - (active?.totalHits ?? 0)),
    per: "hour",
    // null: nothing sent yet, so the hour hasn't started.
    resetsAt: active?.resetTime?.toISOString() ?? null,
  };
};

/** Gives every visitor their full hourly limit back. */
export const resetVisitorLimits = () => visitorStore.resetAll();

/** The current UTC day, for the shared daily limit. */
export const currentDay = () => {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);

  return { start, end: new Date(start.getTime() + 24 * HOUR_MS) };
};

export const describeDailyLimit = (used: number) => ({
  max: DAILY_LIMIT,
  remaining: Math.max(0, DAILY_LIMIT - used),
  per: "day (all visitors)",
  resetsAt: currentDay().end.toISOString(),
});
