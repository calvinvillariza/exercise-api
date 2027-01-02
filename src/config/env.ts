import dotenv from "dotenv";

dotenv.config();

/** An env variable that wasn't set, and the fallback used instead. */
export type MissingEnv = { name: string; fallback: string };

/** Every variable that fell back to a default, collected as the config below
 * is read. Logged once at startup by `warnMissingEnv()` (see server.ts). */
const missingEnv: MissingEnv[] = [];

const isSet = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";

/** Reads `name`; if unset/blank, records it and returns `fallback`. */
const readEnv = (name: string, fallback: string): string => {
  const value = process.env[name];

  if (isSet(value)) return value;

  missingEnv.push({ name, fallback });
  return fallback;
};

const parsePort = (value: string): number => {
  const port = Number(value);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: "${value}"`);
  }

  return port;
};

export const PORT = parsePort(readEnv("PORT", "3000"));
export const NODE_ENV = readEnv("NODE_ENV", "development");
export const IS_PRODUCTION = NODE_ENV === "production";

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** --- SSO / OIDC demo ---
 * Every URL defaults to the local setup (API :PORT, IdP :4000, resource API
 * :5000), so nothing needs setting for `npm run dev`. On a host like Render,
 * set them to the public https URLs of each deployed service.
 */

/** This API's own public base URL — the OIDC redirect URI is built from it.
 * Render sets RENDER_EXTERNAL_URL automatically, so it needn't be set there. */
export const PUBLIC_URL = trimSlash(
  isSet(process.env.RENDER_EXTERNAL_URL) && !isSet(process.env.PUBLIC_URL)
    ? process.env.RENDER_EXTERNAL_URL
    : readEnv("PUBLIC_URL", `http://localhost:${PORT}`),
);

/** The IdP's public URL: the browser is sent here, and it's the exact
 * `iss` value the IdP signs into tokens, so it must match the IdP's own
 * IDP_ISSUER setting character for character. */
export const IDP_ISSUER = trimSlash(
  readEnv("IDP_ISSUER", "http://localhost:4000"),
);

/** Where this server calls the IdP server-to-server (token exchange, JWKS).
 * Same as IDP_ISSUER unless overridden, e.g. Docker Compose's `http://idp:4000`. */
export const IDP_BASE_URL = trimSlash(readEnv("IDP_BASE_URL", IDP_ISSUER));

export const RESOURCE_API_URL = trimSlash(
  readEnv("RESOURCE_API_URL", "http://localhost:5000"),
);

/** --- Salesforce demo ---
 * Defaults match external/salesforce-server.js (the mock). For a real org, use
 * its My Domain URL and an External Client App's consumer key and secret. */
export const SF_LOGIN_URL = trimSlash(
  readEnv("SF_LOGIN_URL", "http://localhost:4100"),
);
export const SF_CLIENT_ID = readEnv("SF_CLIENT_ID", "mock-client-id");
export const SF_CLIENT_SECRET = readEnv(
  "SF_CLIENT_SECRET",
  "mock-client-secret",
);
export const SF_API_VERSION = readEnv("SF_API_VERSION", "v66.0");

/** Same for every org, so it isn't reported as missing. EU-hosted orgs may use
 * api.deu.pubsub.salesforce.com:7443. */
export const SF_PUBSUB_ENDPOINT =
  process.env.SF_PUBSUB_ENDPOINT?.trim() || "api.pubsub.salesforce.com:7443";

/** Opens the visitor dashboard. Unset means the dashboard is switched off, so
 * there is no default to report. */
export const DASHBOARD_ACCESS_CODE =
  process.env.DASHBOARD_ACCESS_CODE?.trim() ?? "";

/** Express "trust proxy" setting: how many proxy hops sit in front of us.
 * Behind a proxy, every request arrives from the proxy's IP, so without this
 * the rate limiter would lump all visitors into one bucket. Trusting proxy
 * headers when there is NO proxy is also wrong: clients could fake
 * X-Forwarded-For to dodge the limit. So:
 *  - TRUST_PROXY set → use it ("false"/"true" or a hop count like "1")
 *  - on Render (which sets RENDER=true) → 1, its load balancer
 *  - otherwise → false (direct connections, e.g. local dev)
 */
export const parseTrustProxy = (
  value: string | undefined,
  onRender: boolean,
): boolean | number => {
  if (value === undefined || value.trim() === "") return onRender ? 1 : false;

  const v = value.trim().toLowerCase();
  if (v === "false") return false;
  if (v === "true") return true;

  const hops = Number(v);
  if (!Number.isInteger(hops) || hops < 0) {
    throw new Error(
      `Invalid TRUST_PROXY: "${value}" (use false, true, or a hop count)`,
    );
  }
  return hops;
};

export const TRUST_PROXY = parseTrustProxy(
  process.env.TRUST_PROXY,
  process.env.RENDER === "true",
);

export const getMissingEnv = (): readonly MissingEnv[] => missingEnv;

/** Builds the startup warning, or null when nothing is missing. Pure, so it
 * can be tested without touching process.env. Prints names and fallbacks
 * only — never a value from the environment. */
export const formatMissingEnvWarning = (
  missing: readonly MissingEnv[],
  isProduction: boolean,
): string | null => {
  if (missing.length === 0) return null;

  const width = Math.max(...missing.map((m) => m.name.length));
  const lines = missing.map(
    (m) => `  - ${m.name.padEnd(width)}  → using default: ${m.fallback}`,
  );
  const hint = isProduction
    ? "In production these defaults point at localhost and are probably wrong. Set them on your host."
    : "Fine for local development. See .env.example to configure them.";

  return [
    `[env] ${missing.length} environment variable(s) not set:`,
    ...lines,
    `[env] ${hint}`,
  ].join("\n");
};

/** Logs the missing-variable warning once. Called from server.ts at startup,
 * so tests that import the app don't print it. */
export const warnMissingEnv = (log: (msg: string) => void = console.warn) => {
  const message = formatMissingEnvWarning(missingEnv, IS_PRODUCTION);

  if (message) log(message);
};
