import { NewLead } from "../types/lead";
import { Result } from "../types/result";

export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Validates an untrusted request body. The UUID check also makes `requestId`
 * safe to put in a URL path and a SOQL string. */
export const parseNewLead = (body: unknown): Result<NewLead, string> => {
  const input = (body ?? {}) as Record<string, unknown>;
  const text = (name: string) =>
    typeof input[name] === "string" ? input[name].trim() : "";

  const requestId = text("requestId").toLowerCase();
  if (!UUID.test(requestId))
    return {
      ok: false,
      error: "requestId must be a UUID (e.g. from crypto.randomUUID())",
    };

  const lead = {
    requestId,
    firstName: text("firstName"),
    lastName: text("lastName"),
    company: text("company"),
  };

  if (!lead.lastName || !lead.company)
    return { ok: false, error: "lastName and company are required" };
  // 40 and 80 are Salesforce's own maximums for the name fields.
  if (lead.firstName.length > 40)
    return { ok: false, error: "firstName must be at most 40 characters" };
  if (lead.lastName.length > 80)
    return { ok: false, error: "lastName must be at most 80 characters" };
  if (lead.company.length > 100)
    return { ok: false, error: "company must be at most 100 characters" };

  return { ok: true, value: lead };
};
