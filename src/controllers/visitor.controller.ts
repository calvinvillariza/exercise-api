import { NextFunction, Request, Response } from "express";
import { parseNewVisitor } from "../helpers/visitor.helper";
import { Inflight } from "../in-flight";
import { currentDay } from "../middleware/leadLimits";
import {
  DAILY_VISITORS,
  MAX_STORED_VISITORS,
} from "../middleware/visitorLimits";
import {
  SalesforceError,
  SalesforceService,
} from "../services/salesforce.service";
import { NewVisitor } from "../types/visitor";

const validateNewVisitor = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const visitor = parseNewVisitor(req.body);
  if (!visitor.ok)
    return res
      .status(400)
      .json({ error: "invalid_input", message: visitor.error });

  res.locals.visitor = visitor.value;
  next();
};

const unavailable = (res: Response, { kind, code }: SalesforceError) => {
  // Not `detail`: Salesforce's messages can repeat the visitor's email.
  console.error(`[visitors] ${kind}: ${code ?? "no usable reply"}`);
  return res.status(502).json({ error: kind });
};

/** Stores a portfolio visitor in Salesforce. Safe to retry with the same
 * requestId. Replies never contain visitor data, not even the sender's own. */
const createVisitor = async (req: Request, res: Response) => {
  const visitor: NewVisitor = res.locals.visitor;
  // Both leave out this requestId, so a retry of a saved entry still succeeds.
  const [today, stored] = await Promise.all([
    SalesforceService.countVisitors(visitor.requestId, currentDay().start),
    SalesforceService.countVisitors(visitor.requestId),
  ]);
  if (!today.ok) return unavailable(res, today.error);
  if (!stored.ok) return unavailable(res, stored.error);

  if (today.value >= DAILY_VISITORS || stored.value >= MAX_STORED_VISITORS)
    return res.status(429).json({
      error: "visitors_full",
      message: "No more entries can be stored right now.",
    });

  const saved = await Inflight.coalesce(
    `salesforce_visitor:${visitor.requestId}`,
    () => SalesforceService.upsertVisitor(visitor),
  );
  if (!saved.ok) return unavailable(res, saved.error);

  res.status(200).json({ received: true });
};

/** The dashboard's data. Only reachable behind accessCodeGuard. */
const getVisitors = async (req: Request, res: Response) => {
  const visitors = await SalesforceService.getVisitors();
  if (!visitors.ok) return unavailable(res, visitors.error);

  res.status(200).json({ visitors: visitors.value });
};

export const VisitorController = {
  validateNewVisitor,
  createVisitor,
  getVisitors,
};
