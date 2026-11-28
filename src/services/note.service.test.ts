import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type * as WebSocket from "ws";
import { NoteService } from "./note.service";

// Minimal stand-in for a ws connection: records everything sent to it.
const fakeClient = () => {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  } as unknown as WebSocket;
  return { ws, sent };
};

const save = (ws: WebSocket, noteId: string, title: string, baseVersion = 0) =>
  NoteService.handleSave(ws, {
    noteId,
    idempotencyKey: crypto.randomUUID(),
    title,
    content: `${title} content`,
    baseVersion,
  });

beforeEach(() => {
  NoteService.notes.clear();
  NoteService.idempotencyCache.clear();
  NoteService.clients.clear();
});

describe("NoteService list", () => {
  it("replies with an empty snapshot when there are no notes", () => {
    const { ws, sent } = fakeClient();

    NoteService.handleList(ws);

    assert.deepEqual(sent, [{ type: "snapshot", notes: [], limit: 5 }]);
  });

  it("replies with every saved note at its latest version", () => {
    const { ws, sent } = fakeClient();
    save(ws, "a", "A");
    save(ws, "b", "B");
    save(ws, "a", "A v2", 1);
    sent.length = 0;

    NoteService.handleList(ws);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "snapshot");
    const notes = sent[0].notes as Record<string, unknown>[];
    assert.equal(notes.length, 2);
    assert.deepEqual(
      notes.map(({ id, title, content, serverVersion }) => ({
        id,
        title,
        content,
        serverVersion,
      })),
      [
        { id: "a", title: "A v2", content: "A v2 content", serverVersion: 2 },
        { id: "b", title: "B", content: "B content", serverVersion: 1 },
      ],
    );
    assert.equal(typeof notes[0].updatedAt, "number");
  });

  it("only answers the requesting client", () => {
    const requester = fakeClient();
    const other = fakeClient();
    NoteService.clients.add(requester.ws);
    NoteService.clients.add(other.ws);

    NoteService.handleList(requester.ws);

    assert.equal(requester.sent.length, 1);
    assert.equal(other.sent.length, 0);
  });
});

describe("NoteService note limit", () => {
  it("rejects creating a note past the limit, without caching the rejection", () => {
    const { ws, sent } = fakeClient();
    for (let i = 0; i < NoteService.MAX_NOTES; i++) save(ws, `n${i}`, `N${i}`);
    sent.length = 0;

    const idempotencyKey = crypto.randomUUID();
    NoteService.handleSave(ws, {
      noteId: "one-too-many",
      idempotencyKey,
      title: "X",
      content: "X",
      baseVersion: 0,
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "rejected");
    assert.equal(sent[0].idempotencyKey, idempotencyKey);
    assert.equal(NoteService.notes.size, NoteService.MAX_NOTES);
    assert.equal(NoteService.idempotencyCache.has(idempotencyKey), false);
  });

  it("still allows editing existing notes when at the limit", () => {
    const { ws, sent } = fakeClient();
    for (let i = 0; i < NoteService.MAX_NOTES; i++) save(ws, `n${i}`, `N${i}`);
    sent.length = 0;

    save(ws, "n0", "N0 edited", 1);

    assert.equal(sent[0].type, "saved");
    assert.equal(sent[0].serverVersion, 2);
  });

  it("allows creating again after a delete frees a slot", () => {
    const { ws, sent } = fakeClient();
    for (let i = 0; i < NoteService.MAX_NOTES; i++) save(ws, `n${i}`, `N${i}`);
    NoteService.handleDelete(ws, { noteId: "n0" });
    sent.length = 0;

    save(ws, "new", "New");

    assert.equal(sent[0].type, "saved");
  });
});

describe("NoteService delete", () => {
  it("removes the note, acks the sender, and broadcasts to other clients", () => {
    const sender = fakeClient();
    const other = fakeClient();
    NoteService.clients.add(sender.ws);
    NoteService.clients.add(other.ws);
    save(sender.ws, "a", "A");
    sender.sent.length = 0;
    other.sent.length = 0;

    NoteService.handleDelete(sender.ws, { noteId: "a" });

    assert.equal(NoteService.notes.has("a"), false);
    assert.deepEqual(sender.sent, [{ type: "deleted", noteId: "a" }]);
    assert.deepEqual(other.sent, [{ type: "note-deleted", noteId: "a" }]);
  });

  it("is idempotent: deleting a missing note acks without broadcasting", () => {
    const sender = fakeClient();
    const other = fakeClient();
    NoteService.clients.add(sender.ws);
    NoteService.clients.add(other.ws);

    NoteService.handleDelete(sender.ws, { noteId: "nope" });

    assert.deepEqual(sender.sent, [{ type: "deleted", noteId: "nope" }]);
    assert.deepEqual(other.sent, []);
  });
});
