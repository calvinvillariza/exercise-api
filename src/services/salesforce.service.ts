import {
  SF_API_VERSION,
  SF_CLIENT_ID,
  SF_CLIENT_SECRET,
  SF_LOGIN_URL,
} from "../config/env";
import { Inflight } from "../in-flight";
import { Result } from "../types/result";

const TIMEOUT_MS = 10_000;

export type SalesforceConfig = {
  loginUrl: string;
  clientId: string;
  clientSecret: string;
  apiVersion: string;
};

/** `auth`: our credentials or token were refused. `unavailable`: no usable
 * reply (network, timeout, non-JSON). `api`: Salesforce rejected the request.
 * `detail` is for server logs, not for API responses. */
export type SalesforceError = {
  kind: "auth" | "unavailable" | "api";
  detail: string;
};

type Session = { accessToken: string; instanceUrl: string };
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
    const body: unknown = await res.json();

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

  /** GETs a path under /services/data/<version>. Token responses carry no
   * expiry, so a 401 is how we learn the token died: refresh, retry ONCE. */
  const get = async <T>(path: string): Promise<Result<T, SalesforceError>> => {
    for (let attempt = 1; ; attempt++) {
      const current = await getSession();
      if (!current.ok) return current;

      const used = current.value;
      const res = await fetchJson(
        `${used.instanceUrl}/services/data/${config.apiVersion}${path}`,
        { headers: { Authorization: `Bearer ${used.accessToken}` } },
      );
      if (!res.ok) return res;
      if (res.value.ok) return { ok: true, value: res.value.body as T };

      const detail = `GET ${path} failed (${res.value.status}): ${JSON.stringify(res.value.body)}`;

      if (res.value.status !== 401)
        return { ok: false, error: { kind: "api", detail } };

      // Only drop the token that failed: a concurrent request may already
      // have replaced it with a fresh one.
      if (session === used) session = undefined;
      if (attempt === 2) return { ok: false, error: { kind: "auth", detail } };
    }
  };

  /** Cheapest useful authenticated call: proves the connection works and shows
   * how much of the daily API quota is left. */
  const getLimits = () =>
    get<{ DailyApiRequests: { Max: number; Remaining: number } }>("/limits");

  return { getLimits };
};

export const SalesforceService = createSalesforceClient({
  loginUrl: SF_LOGIN_URL,
  clientId: SF_CLIENT_ID,
  clientSecret: SF_CLIENT_SECRET,
  apiVersion: SF_API_VERSION,
});
