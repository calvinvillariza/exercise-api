import * as WebSocket from "ws";
import { LeadsCache } from "../leads-cache";
import { LeadChange } from "./leadStream.service";

/** Wait a moment so one bulk edit becomes one message. */
const SETTLE_MS = 500;
/** Each message makes every open page reload, so space them out. */
const MIN_GAP_MS = 3_000;

/** Tells browsers that opted in when leads change. The message says only what
 * kind of change happened, never which lead or its fields: this socket is
 * public. Browsers then reload the list through the normal endpoint. */
export const createLeadWatch = (minGapMs = MIN_GAP_MS) => {
  const watchers = new Set<WebSocket>();
  const changes = new Set<LeadChange>();
  let live = false;
  let lastSentAt = 0;
  let timer: NodeJS.Timeout | undefined;

  const send = (ws: WebSocket, message: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const broadcast = (message: object) =>
    watchers.forEach((ws) => send(ws, message));

  const add = (ws: WebSocket) => {
    watchers.add(ws);
    send(ws, { type: "leads-live", live });
  };
  const remove = (ws: WebSocket) => watchers.delete(ws);

  const flush = () => {
    timer = undefined;
    lastSentAt = Date.now();
    broadcast({ type: "leads-changed", changes: [...changes] });
    changes.clear();
  };

  const onChange = (change: LeadChange) => {
    LeadsCache.invalidate();
    changes.add(change);
    timer ??= setTimeout(
      flush,
      Math.max(SETTLE_MS, lastSentAt + minGapMs - Date.now()),
    );
    timer.unref();
  };

  const onLive = (value: boolean) => {
    if (live === value) return;
    live = value;
    // Changes may have been missed while disconnected. Clear the cache first:
    // pages reload when they hear that updates are live again.
    if (live) LeadsCache.invalidate();
    broadcast({ type: "leads-live", live });
  };

  return { add, remove, onChange, onLive };
};

export const LeadWatch = createLeadWatch();
