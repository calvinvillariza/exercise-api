import {
  SF_API_VERSION,
  SF_CLIENT_ID,
  SF_CLIENT_SECRET,
  SF_LOGIN_URL,
} from "../config/env";
import { escapeSoqlLike } from "../helpers/soql.helper";
import { mapResult } from "../helpers/result.helper";
import { Inflight } from "../in-flight";
import { Lead, NewLead } from "../types/lead";
import { Result } from "../types/result";
import { NewVisitor, Visitor } from "../types/visitor";

const TIMEOUT_MS = 10_000;

export type SalesforceConfig = {
  loginUrl: string;
  clientId: string;
  clientSecret: string;
  apiVersion: string;
};

/** `auth`: our credentials or token were refused. `unavailable`: no usable
 * reply (network, timeout, non-JSON). `api`: Salesforce rejected the request.
 * `detail` is for server logs, not for API responses. It can repeat what was
 * sent, so for personal data log only `code` (e.g. "400 INVALID_EMAIL_ADDRESS"). */
export type SalesforceError = {
  kind: "auth" | "unavailable" | "api";
  detail: string;
  code?: string;
};

/** A Lead as Salesforce sends it (field names are PascalCase). */
type LeadRecord = {
  Id: string;
  Name: string;
  Company: string;
  Status: string;
  Rating: string | null;
};

type VisitorRecord = {
  Id: string;
  Name: string;
  Company__c: string;
  Email__c: string | null;
  CreatedDate: string;
};

const MAX_LEADS = 20;
/** All of them: no more than MAX_STORED_VISITORS are accepted. Salesforce
 * returns up to 2,000 records without paging. */
const MAX_VISITORS = 2000;
/** Salesforce deletes at most 200 records per call. */
const DELETE_BATCH = 200;
/** Stops a reset from running forever; 2,000 leads is about all a Developer
 * org's storage can hold. */
const MAX_DELETE_BATCHES = 10;

/** `orgId` is needed only by the Pub/Sub API. */
export type Session = {
  accessToken: string;
  instanceUrl: string;
  orgId: string;
};
/** Salesforce reports errors as an array of `{ errorCode, message }`. */
const errorCode = (status: number, body: unknown) =>
  [status, ...(Array.isArray(body) ? body.map((e) => e?.errorCode) : [])].join(
    " ",
  );

type JsonResponse = { status: number; ok: boolean; body: unknown };

const fetchJson = async (
  url: string,
  init: RequestInit,
): Promise<Result<JsonResponse, SalesforceError>> => {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    const body: unknown = text ? JSON.parse(text) : null;

    return { ok: true, value: { status: res.status, ok: res.ok, body } };
  } catch (err) {
    return { ok: false, error: { kind: "unavailable", detail: String(err) } };
  }
};

/** A factory rather than module-level state, so tests can create a client
 * pointed at the mock with its own empty session. */
export const createSalesforceClient = (config: SalesforceConfig) => {
  /** Deliberately NOT in cache.ts: GET /cache/debug-dump is public and would
   * expose the access token. */
  let session: Session | undefined;

  const requestSession = async (): Promise<
    Result<Session, SalesforceError>
  > => {
    const res = await fetchJson(`${config.loginUrl}/services/oauth2/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: config.clientId,
        client_secret: config.clientSecret,
      }),
    });

    if (!res.ok) return res;

    const body = res.value.body as {
      access_token?: string;
      instance_url?: string;
      id?: string;
      error?: string;
      error_description?: string;
    };

    if (!res.value.ok || !body.access_token || !body.instance_url) {
      return {
        ok: false,
        error: {
          kind: "auth",
          detail: `token request failed (${res.value.status}): ${body.error}: ${body.error_description}`,
        },
      };
    }

    session = {
      accessToken: body.access_token,
      instanceUrl: body.instance_url,
      // `id` is a URL: https://login.salesforce.com/id/<org id>/<user id>
      orgId: body.id?.split("/id/")[1]?.split("/")[0] ?? "",
    };
    return { ok: true, value: session };
  };

  /** Reuses the token; concurrent callers without one share a single request. */
  const getSession = async (): Promise<Result<Session, SalesforceError>> =>
    session
      ? { ok: true, value: session }
      : Inflight.coalesce(
          `salesforce-token:${config.loginUrl}:${config.clientId}`,
          requestSession,
        );

  /** Forgets a token that was refused, unless a fresh one already replaced it. */
  const dropSession = (used: Session) => {
    if (session === used) session = undefined;
  };

  /** Calls a path under /services/data/<version>. Token responses carry no
   * expiry, so a 401 is how we learn the token died: refresh, retry ONCE. */
  const request = async <T>(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {},
  ): Promise<Result<T, SalesforceError>> => {
    for (let attempt = 1; ; attempt++) {
      const current = await getSession();
      if (!current.ok) return current;

      const used = current.value;
      const res = await fetchJson(
        `${used.instanceUrl}/services/data/${config.apiVersion}${path}`,
        {
          ...init,
          headers: {
            ...init.headers,
            Authorization: `Bearer ${used.accessToken}`,
          },
        },
      );
      if (!res.ok) return res;
      if (res.value.ok) return { ok: true, value: res.value.body as T };

      const detail = `${init.method ?? "GET"} ${path} failed (${res.value.status}): ${JSON.stringify(res.value.body)}`;

      const code = errorCode(res.value.status, res.value.body);

      if (res.value.status !== 401)
        return { ok: false, error: { kind: "api", detail, code } };

      dropSession(used);
      if (attempt === 2)
        return { ok: false, error: { kind: "auth", detail, code } };
    }
  };

  /** Cheapest useful authenticated call: proves the connection works and shows
   * how much of the daily API quota is left. */
  const getLimits = () =>
    request<{ DailyApiRequests: { Max: number; Remaining: number } }>(
      "/limits",
    );

  /** The newest leads, optionally only those whose company contains `company`.
   * Fields are listed explicitly: SOQL has no `SELECT *`. */
  const getLeads = async (
    company?: string,
  ): Promise<Result<Lead[], SalesforceError>> => {
    const where = company
      ? ` WHERE Company LIKE '%${escapeSoqlLike(company)}%'`
      : "";
    const soql = `SELECT Id, Name, Company, Status, Rating FROM Lead${where} ORDER BY CreatedDate DESC LIMIT ${MAX_LEADS}`;
    const result = await request<{ records: LeadRecord[] }>(
      `/query?${new URLSearchParams({ q: soql })}`,
    );

    return mapResult(result, ({ records }) =>
      records.map((r) => ({
        id: r.Id,
        name: r.Name,
        company: r.Company,
        status: r.Status,
        rating: r.Rating,
      })),
    );
  };

  /** How many demo requests were created since `since`, not counting
   * `exceptRequestId` (must be a validated UUID). */
  const countDemoRequests = async (
    since: Date,
    exceptRequestId?: string,
  ): Promise<Result<number, SalesforceError>> => {
    const except = exceptRequestId
      ? ` AND External_Id__c != '${exceptRequestId}'`
      : "";
    const soql = `SELECT COUNT() FROM Lead WHERE External_Id__c != null AND CreatedDate >= ${since.toISOString()}${except}`;
    const result = await request<{ totalSize: number }>(
      `/query?${new URLSearchParams({ q: soql })}`,
    );

    return mapResult(result, ({ totalSize }) => totalSize);
  };

  /** Upsert by External ID: creates the lead, or updates it if this requestId
   * was already saved. That makes a retry safe even after a timeout, when we
   * can't know whether the first attempt went through. */
  const upsertLead = (lead: NewLead) =>
    request<{ created: boolean }>(
      `/sobjects/Lead/External_Id__c/${lead.requestId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          // Duplicate rules compare names, so two visitors called "Sam Lee"
          // could be refused. Our requestId already handles real duplicates.
          "Sforce-Duplicate-Rule-Header": "allowSave=true",
        },
        body: JSON.stringify({
          FirstName: lead.firstName || null,
          LastName: lead.lastName,
          Company: lead.company,
        }),
      },
    );

  /** Deletes the leads created through this API, and only those: they're the
   * ones with an External_Id__c. Leads added by hand in Salesforce are kept.
   * `complete` is false if some couldn't be deleted. */
  const deleteDemoRequests = async (): Promise<
    Result<{ deleted: number; complete: boolean }, SalesforceError>
  > => {
    const soql = `SELECT Id FROM Lead WHERE External_Id__c != null LIMIT ${DELETE_BATCH}`;
    let deleted = 0;

    for (let batch = 0; batch < MAX_DELETE_BATCHES; batch++) {
      const found = await request<{ records: { Id: string }[] }>(
        `/query?${new URLSearchParams({ q: soql })}`,
      );
      if (!found.ok) return found;

      const ids = found.value.records.map((r) => r.Id);
      if (ids.length === 0)
        return { ok: true, value: { deleted, complete: true } };

      const result = await request<{ success: boolean }[]>(
        `/composite/sobjects?ids=${ids.join(",")}&allOrNone=false`,
        { method: "DELETE" },
      );
      if (!result.ok) return result;

      const succeeded = result.value.filter((r) => r.success).length;
      deleted += succeeded;

      // The next query would return the same failed leads again, so stop.
      if (succeeded < ids.length) break;
    }

    return { ok: true, value: { deleted, complete: false } };
  };

  /** How many portfolio visitors are stored, optionally only since `since`, not
   * counting `exceptRequestId` (must be a validated UUID). */
  const countVisitors = async (
    exceptRequestId: string,
    since?: Date,
  ): Promise<Result<number, SalesforceError>> => {
    const from = since ? ` AND CreatedDate >= ${since.toISOString()}` : "";
    const soql = `SELECT COUNT() FROM Portfolio_Visitor__c WHERE External_Id__c != '${exceptRequestId}'${from}`;
    const result = await request<{ totalSize: number }>(
      `/query?${new URLSearchParams({ q: soql })}`,
    );

    return mapResult(result, ({ totalSize }) => totalSize);
  };

  /** Same upsert as upsertLead, into a separate private object: leads are
   * public here and "Reset demo" deletes them. */
  const upsertVisitor = (visitor: NewVisitor) =>
    request<{ created: boolean }>(
      `/sobjects/Portfolio_Visitor__c/External_Id__c/${visitor.requestId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          Name: visitor.name,
          Company__c: visitor.company,
          Email__c: visitor.email || null,
        }),
      },
    );

  /** Every stored visitor, newest first. Personal data: use it only behind
   * accessCodeGuard. */
  const getVisitors = async (): Promise<Result<Visitor[], SalesforceError>> => {
    const soql = `SELECT Id, Name, Company__c, Email__c, CreatedDate FROM Portfolio_Visitor__c ORDER BY CreatedDate DESC LIMIT ${MAX_VISITORS}`;
    const result = await request<{ records: VisitorRecord[] }>(
      `/query?${new URLSearchParams({ q: soql })}`,
    );

    return mapResult(result, ({ records }) =>
      records.map((r) => ({
        id: r.Id,
        name: r.Name,
        company: r.Company__c,
        email: r.Email__c,
        // Salesforce sends "+0000", which not every browser can parse.
        createdAt: new Date(r.CreatedDate).toISOString(),
      })),
    );
  };

  return {
    getSession,
    dropSession,
    getLimits,
    getLeads,
    countDemoRequests,
    upsertLead,
    deleteDemoRequests,
    countVisitors,
    upsertVisitor,
    getVisitors,
  };
};

export const SalesforceService = createSalesforceClient({
  loginUrl: SF_LOGIN_URL,
  clientId: SF_CLIENT_ID,
  clientSecret: SF_CLIENT_SECRET,
  apiVersion: SF_API_VERSION,
});
