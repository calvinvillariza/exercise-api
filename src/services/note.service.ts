import * as WebSocket from "ws";

// Wire shape of a "save" message sent by the client — distinct from the
// domain `Note` type, which uses `id` rather than `noteId`.
interface SaveMessage {
  noteId: string;
  idempotencyKey: string;
  title: string;
  content: string;
  baseVersion: number;
}

// Wire shape of messages sent back to clients: "saved" / "conflict" acks and
// "note-updated" broadcasts.
type ServerMessage = { type: string } & Record<string, unknown>;

// In-memory "database" of notes: id -> { title, content, serverVersion, updatedAt }
const notes = new Map();

// Idempotency cache: idempotencyKey -> the exact response object already sent.
const idempotencyCache = new Map();

const clients = new Set<WebSocket>();

const handleSave = (ws: WebSocket, msg: SaveMessage) => {
  const { noteId, idempotencyKey, title, content, baseVersion } = msg;

  // --- Idempotency check FIRST, before anything else ---
  if (idempotencyCache.has(idempotencyKey)) {
    send(ws, idempotencyCache.get(idempotencyKey));
    return;
  }

  const current = notes.get(noteId);
  const currentVersion = current ? current.serverVersion : 0;

  // --- Optimistic concurrency check ---
  if (currentVersion !== baseVersion) {
    const response = {
      type: "conflict",
      idempotencyKey,
      noteId,
      serverVersion: currentVersion,
      serverTitle: current ? current.title : "",
      serverContent: current ? current.content : "",
      serverUpdatedAt: current ? current.updatedAt : Date.now(),
    };

    idempotencyCache.set(idempotencyKey, response); // cache the conflict too — a retry of the SAME attempt should get the SAME answer
    send(ws, response);

    return;
  }

  // --- Apply the write ---
  const newVersion = currentVersion + 1;
  const updatedAt = Date.now();

  notes.set(noteId, { title, content, serverVersion: newVersion, updatedAt });

  const response = {
    type: "saved",
    idempotencyKey,
    noteId,
    serverVersion: newVersion,
  };

  idempotencyCache.set(idempotencyKey, response);
  send(ws, response);

  // --- Broadcast to everyone ELSE ---
  const broadcast = {
    type: "note-updated",
    noteId,
    title,
    content,
    serverVersion: newVersion,
    serverUpdatedAt: updatedAt,
  };

  for (const client of clients) {
    if (client !== ws && client.readyState === client.OPEN) {
      send(client, broadcast);
    }
  }
};

const send = (ws: WebSocket, obj: ServerMessage) => {
  ws.send(JSON.stringify(obj));
};

const _getNote = (id: string) => {
  return notes.get(id);
};
const _saveCallCount = () => {
  return idempotencyCache.size;
};

export const NoteService = {
  notes,
  idempotencyCache,
  clients,
  handleSave,
  send,
  _getNote,
  _saveCallCount,
};
