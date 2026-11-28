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

// Hard cap on how many notes may exist at once. Saves that would CREATE a
// note past this are rejected; edits to existing notes are never blocked.
const MAX_NOTES = 5;

interface DeleteMessage {
  noteId: string;
}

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

  // --- Capacity check: only a save that CREATES a note can hit the cap ---
  // Deliberately NOT cached under the idempotency key: nothing changed on
  // the server, and the same attempt may succeed once a note is deleted.
  if (!current && notes.size >= MAX_NOTES) {
    send(ws, {
      type: "rejected",
      idempotencyKey,
      noteId,
      reason: `Note limit reached (${MAX_NOTES}). Delete a note to add another.`,
    });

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

// Every note in wire shape, so a freshly connected client can learn which
// notes exist — "get" alone can't help a client that knows no ids yet.
const listNotes = () => {
  return Array.from(notes, ([id, note]) => ({
    id,
    title: note.title,
    content: note.content,
    serverVersion: note.serverVersion,
    updatedAt: note.updatedAt,
  }));
};

const handleList = (ws: WebSocket) => {
  send(ws, { type: "snapshot", notes: listNotes(), limit: MAX_NOTES });
};

// Idempotent: deleting a note that's already gone still answers "deleted",
// so a retried or duplicate delete never errors.
const handleDelete = (ws: WebSocket, msg: DeleteMessage) => {
  const { noteId } = msg;
  const existed = notes.delete(noteId);

  send(ws, { type: "deleted", noteId });

  if (!existed) return;

  for (const client of clients) {
    if (client !== ws && client.readyState === client.OPEN) {
      send(client, { type: "note-deleted", noteId });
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
  handleList,
  handleDelete,
  listNotes,
  MAX_NOTES,
  send,
  _getNote,
  _saveCallCount,
};
