type NoteId = string;

interface NoteBase {
  id: NoteId;
  title: string;
  content: string;
  updatedAt: number; // local timestamp of last edit
}

export type Note =
  | (NoteBase & {
      status: "synced";
      serverVersion: number;
    })
  | (NoteBase & {
      status: "dirty"; // has local edits not yet sent to the server
      serverVersion: number;
    })
  | (NoteBase & {
      status: "saving"; // a save request is currently in flight
      serverVersion: number;
      idempotencyKey: string; // REQUIRED — you cannot construct "saving" without one
      queuedEdit?: {
        title: string;
        content: string;
        updatedAt: number;
      };
    })
  | (NoteBase & {
      status: "conflict"; // server rejected our save: someone else changed it first
      serverVersion: number;
      serverContent: string; // the competing version — required to resolve anything
      serverUpdatedAt: number;
    })
  | (NoteBase & {
      status: "error"; // save failed (network, server error, etc.)
      serverVersion: number;
      errorMessage: string;
    });
