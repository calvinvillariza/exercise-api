import { Request, Response } from "express";
import { cache } from "../cache";
import { SF_API_VERSION } from "../config/env";
import { Inflight } from "../in-flight";
import {
  SalesforceError,
  SalesforceService,
} from "../services/salesforce.service";

const STATUS_KEY = "salesforce_status";
const STATUS_TTL_MS = 30_000;
const LEADS_KEY = "salesforce_leads";
const LEADS_TTL_MS = 30_000;
const MAX_COMPANY_LENGTH = 50;

/** Details stay in our logs; the caller only learns the kind of failure. */
const logFailure = (error: SalesforceError) =>
  console.error(`[salesforce] ${error.kind}: ${error.detail}`);

/** Reports whether we can reach Salesforce. This route is public and the daily
 * API quota is small, so a success is cached briefly. */
const getStatus = async (req: Request, res: Response) => {
  const cached = cache.get(STATUS_KEY);
  if (cached) return res.status(200).json({ ...cached, source: "cache" });

  const limits = await Inflight.coalesce(STATUS_KEY, () =>
    SalesforceService.getLimits(),
  );

  if (!limits.ok) {
    logFailure(limits.error);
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

/** Lists the newest leads, optionally filtered with `?company=`.
 *
 * Only the unfiltered list is cached. Caching each search would let anyone grow
 * the in-memory cache without limit by sending random text; searches are
 * rate-limited in the router instead. */
const getLeads = async (req: Request, res: Response) => {
  const { company: input } = req.query;

  // Express gives an array or object for ?company=a&company=b or ?company[x]=1.
  if (input !== undefined && typeof input !== "string")
    return res.status(400).json({ error: "company must be a single value" });

  const company = input?.trim() ?? "";
  if (company.length > MAX_COMPANY_LENGTH)
    return res.status(400).json({
      error: `company must be at most ${MAX_COMPANY_LENGTH} characters`,
    });

  if (!company) {
    const cached = cache.get(LEADS_KEY);
    if (cached) return res.status(200).json({ leads: cached, source: "cache" });
  }

  const result = await Inflight.coalesce(`${LEADS_KEY}:${company}`, () =>
    SalesforceService.getLeads(company),
  );

  if (!result.ok) {
    logFailure(result.error);
    return res.status(502).json({ error: result.error.kind });
  }

  if (!company) cache.set(LEADS_KEY, result.value, LEADS_TTL_MS);
  res.status(200).json({ leads: result.value, source: "salesforce" });
};

export const SalesforceController = { getStatus, getLeads };
