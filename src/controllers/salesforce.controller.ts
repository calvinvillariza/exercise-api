import { Request, Response } from "express";
import { cache } from "../cache";
import { SF_API_VERSION } from "../config/env";
import { Inflight } from "../in-flight";
import { SalesforceService } from "../services/salesforce.service";

const STATUS_KEY = "salesforce_status";
const STATUS_TTL_MS = 30_000;

/** Reports whether we can reach Salesforce. This route is public and the daily
 * API quota is small, so a success is cached briefly. */
const getStatus = async (req: Request, res: Response) => {
  const cached = cache.get(STATUS_KEY);
  if (cached) return res.status(200).json({ ...cached, source: "cache" });

  const limits = await Inflight.coalesce(STATUS_KEY, () =>
    SalesforceService.getLimits(),
  );

  if (!limits.ok) {
    // Details stay in our logs; the caller only learns the kind of failure.
    console.error(`[salesforce] ${limits.error.kind}: ${limits.error.detail}`);
    return res.status(502).json({ connected: false, error: limits.error.kind });
  }

  const { Max, Remaining } = limits.value.DailyApiRequests;
  const status = {
    connected: true,
    apiVersion: SF_API_VERSION,
    dailyApiRequests: { max: Max, remaining: Remaining },
  };

  cache.set(STATUS_KEY, status, STATUS_TTL_MS);
  res.status(200).json({ ...status, source: "salesforce" });
};

export const SalesforceController = { getStatus };
