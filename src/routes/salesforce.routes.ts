import { Router } from "express";
import { SalesforceController } from "../controllers/salesforce.controller";

const salesforceRouter = Router();

salesforceRouter.get("/status", SalesforceController.getStatus);

export default salesforceRouter;
