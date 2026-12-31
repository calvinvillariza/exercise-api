import * as grpc from "@grpc/grpc-js";
import * as WebSocket from "ws";
import app from "./app";
import {
  PORT,
  SF_LOGIN_URL,
  SF_PUBSUB_ENDPOINT,
  warnMissingEnv,
} from "./config/env";
import { EventEmitter } from "stream";
import { createLeadStream } from "./services/leadStream.service";
import { LeadWatch } from "./services/leadWatch.service";
import { SalesforceService } from "./services/salesforce.service";
import { WebSocketModule } from "./websocket";

warnMissingEnv();

const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

const wss = new WebSocket.Server({ server });
const eventEmitter = new EventEmitter();

const { stop: stopWebSocket } = WebSocketModule.runWebSocket(
  wss,
  eventEmitter,
  PORT,
);

const leadStream = createLeadStream({
  endpoint: SF_PUBSUB_ENDPOINT,
  credentials: grpc.credentials.createSsl(),
  getSession: SalesforceService.getSession,
  dropSession: SalesforceService.dropSession,
  onChange: LeadWatch.onChange,
  onLive: LeadWatch.onLive,
});

// The mock (plain http) has no Pub/Sub API, so live updates need a real org.
if (SF_LOGIN_URL.startsWith("https://")) leadStream.start();
else console.log("[lead-stream] off: SF_LOGIN_URL is not a real org");

const shutdown = (signal: string) => {
  console.log(`${signal} received: closing server gracefully`);

  leadStream.stop();
  stopWebSocket();

  wss.close(() => {
    server.close((err) => {
      if (err) {
        console.error(err);
        process.exit(1);
      }

      process.exit(0);
    });
  });

  setTimeout(() => {
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
