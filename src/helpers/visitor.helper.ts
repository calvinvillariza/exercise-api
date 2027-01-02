import { Result } from "../types/result";
import { NewVisitor } from "../types/visitor";
import { UUID } from "./lead.helper";

/** Stricter than the email standard on purpose: Salesforce refuses unusual
 * addresses, and a clear 400 here beats an unclear failure there. */
const EMAIL = /^[a-z0-9_%+-]+(\.[a-z0-9_%+-]+)*@([a-z0-9-]+\.)+[a-z]{2,}$/i;

/** Validates an untrusted request body. Messages never repeat the input. */
export const parseNewVisitor = (body: unknown): Result<NewVisitor, string> => {
  const input = (body ?? {}) as Record<string, unknown>;
  const text = (name: string) =>
    typeof input[name] === "string" ? input[name].trim() : "";

  const visitor = {
    requestId: text("requestId").toLowerCase(),
    name: text("name"),
    company: text("company"),
    email: text("email"),
  };

  if (!UUID.test(visitor.requestId))
    return { ok: false, error: "requestId must be a UUID" };
  if (!visitor.name || !visitor.company)
    return { ok: false, error: "name and company are required" };
  // 80 is Salesforce's own maximum for the name and email fields.
  if (visitor.name.length > 80)
    return { ok: false, error: "name must be at most 80 characters" };
  if (visitor.company.length > 100)
    return { ok: false, error: "company must be at most 100 characters" };
  if (visitor.email.length > 80)
    return { ok: false, error: "email must be at most 80 characters" };
  if (visitor.email && !EMAIL.test(visitor.email))
    return { ok: false, error: "email must be a valid address" };

  return { ok: true, value: visitor };
};
