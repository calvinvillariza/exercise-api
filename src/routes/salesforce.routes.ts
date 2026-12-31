import { Router } from "express";
import rateLimit from "express-rate-limit";
import { SalesforceController } from "../controllers/salesforce.controller";

const salesforceRouter = Router();

/** Every search uses up daily API quota, so searches get a tighter limit than
 * the general one in app.ts. The unfiltered list is cached, so it's exempt. */
const searchLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.query.company === undefined,
});

salesforceRouter.get("/status", SalesforceController.getStatus);
salesforceRouter.get("/leads", searchLimiter, SalesforceController.getLeads);

export default salesforceRouter;
