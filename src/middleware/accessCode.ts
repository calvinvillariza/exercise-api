import { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { DASHBOARD_ACCESS_CODE } from "../config/env";
import { isUsableCode } from "../helpers/accessCode.helper";
import { HOUR_MS, visitorKey } from "./leadLimits";

/** Wrong codes allowed per address in 15 minutes. */
export const WRONG_CODE_LIMIT = 5;
/** Wrong codes allowed per hour from everyone together, in case someone guesses
 * from many addresses. It can lock the owner out for a while too; the dashboard
 * inside Salesforce still works then. */
export const WRONG_CODE_TOTAL = 50;

/** Counts only wrong codes (401), so opening the dashboard often is fine. */
const wrongCodes = {
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req: Request, res: Response) =>
    res.statusCode !== 401,
  message: {
    error: "too_many_attempts",
    message: "Too many wrong codes. Please try again later.",
  },
};

/** Sent in a header: URLs end up in logs and browser history. */
const requireAccessCode = (req: Request, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "no-store");

  if (!isUsableCode(DASHBOARD_ACCESS_CODE))
    return res.status(503).json({
      error: "dashboard_off",
      message: "The dashboard is switched off: no valid access code is set.",
    });
  if (req.get("X-Access-Code") !== DASHBOARD_ACCESS_CODE)
    return res
      .status(401)
      .json({ error: "wrong_code", message: "Wrong access code." });

  next();
};

/** Every route that returns visitors must start with these. */
export const accessCodeGuard = [
  rateLimit({
    ...wrongCodes,
    windowMs: HOUR_MS / 4,
    limit: WRONG_CODE_LIMIT,
    keyGenerator: visitorKey,
  }),
  rateLimit({
    ...wrongCodes,
    windowMs: HOUR_MS,
    limit: WRONG_CODE_TOTAL,
    keyGenerator: () => "everyone",
  }),
  requireAccessCode,
];
