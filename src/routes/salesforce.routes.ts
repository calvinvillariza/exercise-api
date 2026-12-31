import { Router } from "express";
import { SalesforceController } from "../controllers/salesforce.controller";
import {
  createLeadLimiter,
  resetLimiter,
  searchLimiter,
} from "../middleware/leadLimits";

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

export default salesforceRouter;
