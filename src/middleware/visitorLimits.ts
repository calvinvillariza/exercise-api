import rateLimit from "express-rate-limit";
import { HOUR_MS, visitorKey } from "./leadLimits";

/** Entries one person may send per hour. */
export const PERSON_LIMIT = 5;
/** Entries accepted per UTC day from everyone together. */
export const DAILY_VISITORS = 20;
/** Entries stored at once. The org holds about 2,500 records in total, and
 * VisitorCleanup (Apex) frees space by deleting entries after 90 days. */
export const MAX_STORED_VISITORS = 1000;

/** Has its own counter, so "Reset demo" on the Leads page doesn't clear it. */
export const createVisitorLimiter = rateLimit({
  windowMs: HOUR_MS,
  limit: PERSON_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: visitorKey,
  message: {
    error: "visitor_limit",
    message: "Too many entries from this address. Please try again later.",
  },
});
