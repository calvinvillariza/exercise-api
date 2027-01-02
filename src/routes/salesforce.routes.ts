import { Router } from "express";
import { SalesforceController } from "../controllers/salesforce.controller";
import { VisitorController } from "../controllers/visitor.controller";
import {
  createLeadLimiter,
  resetLimiter,
  searchLimiter,
} from "../middleware/leadLimits";
import { accessCodeGuard } from "../middleware/accessCode";
import { createVisitorLimiter } from "../middleware/visitorLimits";

const salesforceRouter = Router();

salesforceRouter.get("/status", SalesforceController.getStatus);
salesforceRouter.get("/leads", searchLimiter, SalesforceController.getLeads);
salesforceRouter.get("/leads/limits", SalesforceController.getLeadLimits);
// Validation runs first, so a typo doesn't use up one of a visitor's requests.
salesforceRouter.post(
  "/leads",
  SalesforceController.validateNewLead,
  createLeadLimiter,
  SalesforceController.createLead,
);
salesforceRouter.post("/reset", resetLimiter, SalesforceController.reset);
// Visitors are personal data: anyone may add themselves, but reading them needs
// the access code.
salesforceRouter.post(
  "/visitors",
  VisitorController.validateNewVisitor,
  createVisitorLimiter,
  VisitorController.createVisitor,
);
salesforceRouter.get(
  "/visitors",
  accessCodeGuard,
  VisitorController.getVisitors,
);

export default salesforceRouter;
