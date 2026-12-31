import { EventEmitter } from "events";
import * as WebSocket from "ws";
import { LeadWatch } from "./services/leadWatch.service";
import { NoteService } from "./services/note.service";

type PriceUpdate = {
  price: number;
  ts: number;
};

const runWebSocket = (
  wss: WebSocket.Server,
  eventEmitter: EventEmitter,
  port: number,
) => {
  eventEmitter.setMaxListeners(1000);

  const broadcastInterval = setInterval(() => {
    eventEmitter.emit("update", { price: Math.random() * 100, ts: Date.now() });
  }, 500);

  console.log(`WebSocket server running on ws://localhost:${port}`);

  const noteService = NoteService;

  let connectionCount = 0;

  wss.on("connection", (ws: WebSocket) => {
    connectionCount++;
    noteService.clients.add(ws);

    const id = connectionCount;

    console.log(`[CONNECT] client #${id}`);

    const handler = (data: PriceUpdate) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            ...data,
            clientId: id,
          }),
        );
      }
    };

    eventEmitter.on("update", handler);

    ws.on("message", (raw) => {
      let msg;

      console.log("[NOTES]", noteService.notes);

      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // ignore malformed messages
      }

      if (msg.type === "save") {
        noteService.handleSave(ws, msg);
      } else if (msg.type === "watch-leads") {
        LeadWatch.add(ws);
      } else if (msg.type === "list") {
        noteService.handleList(ws);
      } else if (msg.type === "delete") {
        noteService.handleDelete(ws, msg);
      } else if (msg.type === "get") {
        const note = noteService._getNote(msg.noteId);

        ws.send(
          JSON.stringify(
            note
              ? { type: "note", id: msg.noteId, ...note }
              : { type: "not-found", id: msg.noteId },
          ),
        );
      }
    });

    ws.on("close", () => {
      noteService.clients.delete(ws);
      LeadWatch.remove(ws);
      eventEmitter.off("update", handler);
      eventEmitter.off("message", noteService.handleSave);

      console.log(
        `[DISCONNECT] client #${id} - listener count is now: ${eventEmitter.listenerCount("update")}`,
      );
    });
  });

  const statusInterval = setInterval(() => {
    if (global.gc) global.gc();

    const heapUsed = process.memoryUsage().heapUsed;
    const mem = heapUsed / 1024 / 1024;

    console.log(
      `--- STATUS: listener=${eventEmitter.listenerCount("update")} | HEAPUSED=${heapUsed} MEM=${mem.toFixed(2)}MB | NOTE_SAVES=${noteService._saveCallCount()} ---`,
    );
  }, 3000);

  const stop = () => {
    clearInterval(broadcastInterval);
    clearInterval(statusInterval);
    wss.clients.forEach((client) => client.terminate());
  };

  return { wss, stop };
};

export const WebSocketModule = {
  runWebSocket,
};
