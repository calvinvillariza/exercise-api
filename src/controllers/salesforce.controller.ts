import { NextFunction, Request, Response } from "express";
import { cache } from "../cache";
import { SF_API_VERSION } from "../config/env";
import { parseNewLead } from "../helpers/lead.helper";
import { Inflight } from "../in-flight";
import {
  currentDay,
  DAILY_LIMIT,
  describeDailyLimit,
  getVisitorLimit,
  resetVisitorLimits,
} from "../middleware/leadLimits";
import {
  SalesforceError,
  SalesforceService,
} from "../services/salesforce.service";
import { NewLead } from "../types/lead";

const STATUS_KEY = "salesforce_status";
const STATUS_TTL_MS = 30_000;
const LEADS_KEY = "salesforce_leads";
const LEADS_TTL_MS = 30_000;
const MAX_COMPANY_LENGTH = 50;
const DAILY_USED_KEY = "salesforce_demo_requests_today";
const DAILY_USED_TTL_MS = 30_000;
const NOTICE =
  "This is a public demo. Please use made-up details: anyone can see the name and company you enter.";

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

/** Lets the form show the limits BEFORE a visitor submits anything. */
const getLeadLimits = async (req: Request, res: Response) => {
  let used: number | undefined = cache.get(DAILY_USED_KEY);

  if (used === undefined) {
    const count = await Inflight.coalesce(DAILY_USED_KEY, () =>
      SalesforceService.countDemoRequests(currentDay().start),
    );

    if (!count.ok) {
      logFailure(count.error);
      return res.status(502).json({ error: count.error.kind });
    }

    used = count.value;
    cache.set(DAILY_USED_KEY, used, DAILY_USED_TTL_MS);
  }

  res.status(200).json({
    notice: NOTICE,
    limits: {
      visitor: await getVisitorLimit(req),
      daily: describeDailyLimit(used),
    },
  });
};

const validateNewLead = (req: Request, res: Response, next: NextFunction) => {
  const lead = parseNewLead(req.body);
  if (!lead.ok)
    return res
      .status(400)
      .json({ error: "invalid_input", message: lead.error });

  res.locals.lead = lead.value;
  next();
};

/** Creates a Lead from a demo request. Safe to retry with the same requestId.
 *
 * The daily count comes from Salesforce rather than memory, so restarts don't
 * reset it. Simultaneous requests can pass the check together and overshoot by
 * a few, which is fine for a cap that only protects storage. */
const createLead = async (req: Request, res: Response) => {
  const lead: NewLead = res.locals.lead;
  const unavailable = (error: SalesforceError) => {
    logFailure(error);
    return res.status(502).json({
      error: error.kind,
      message:
        "We couldn't confirm your request. Retry with the same requestId; it won't create a duplicate.",
    });
  };

  // Leaves out this requestId, so retrying a saved request still works when
  // that request was the one that filled the day.
  const others = await SalesforceService.countDemoRequests(
    currentDay().start,
    lead.requestId,
  );
  if (!others.ok) return unavailable(others.error);

  if (others.value >= DAILY_LIMIT) {
    const daily = describeDailyLimit(others.value);
    const seconds = Math.ceil((Date.parse(daily.resetsAt) - Date.now()) / 1000);

    return res
      .status(429)
      .set("Retry-After", String(seconds))
      .json({
        error: "daily_limit",
        message: `This demo accepts ${DAILY_LIMIT} requests per day and today's are used up. Try again after ${daily.resetsAt}.`,
        limits: { visitor: await getVisitorLimit(req), daily },
      });
  }

  // A double-click sends the same requestId twice at once: share one call.
  const saved = await Inflight.coalesce(
    `salesforce_upsert:${lead.requestId}`,
    () => SalesforceService.upsertLead(lead),
  );
  if (!saved.ok) return unavailable(saved.error);

  // Show the new lead and count right away instead of after the TTL.
  cache.invalidate(LEADS_KEY);
  cache.invalidate(DAILY_USED_KEY);

  const { created } = saved.value;
  res.status(created ? 201 : 200).json({
    requestId: lead.requestId,
    created,
    message: created
      ? "Demo request received."
      : "This request was already received, so no duplicate was created.",
    limits: {
      visitor: await getVisitorLimit(req),
      daily: describeDailyLimit(others.value + 1),
    },
  });
};

/** Returns the demo to a fresh state: deletes the leads visitors created and
 * gives back all limits. Safe to repeat: with nothing left it deletes 0. */
const reset = async (req: Request, res: Response) => {
  const result = await Inflight.coalesce("salesforce_reset", () =>
    SalesforceService.deleteDemoRequests(),
  );

  // Even a failed reset may have deleted some leads, so always drop the caches.
  cache.invalidate(LEADS_KEY);
  cache.invalidate(DAILY_USED_KEY);

  if (!result.ok) {
    logFailure(result.error);
    return res.status(502).json({
      error: result.error.kind,
      message: "The reset may be incomplete. It's safe to run it again.",
    });
  }

  const { deleted, complete } = result.value;
  if (!complete)
    return res.status(502).json({
      error: "incomplete",
      deleted,
      message: "Some leads were not deleted. It's safe to run it again.",
    });

  // The daily limit needs no reset: it's counted from the leads just deleted.
  await resetVisitorLimits();
  console.log(`[salesforce] reset: deleted ${deleted} demo lead(s)`);
  res.status(200).json({
    deleted,
    message: "Demo reset. Leads added directly in Salesforce were kept.",
  });
};

export const SalesforceController = {
  reset,
  getStatus,
  getLeads,
  getLeadLimits,
  validateNewLead,
  createLead,
};
