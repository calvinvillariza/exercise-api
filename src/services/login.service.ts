import { createRemoteJWKSet } from "jose";
import {
  IDP_BASE_URL,
  IDP_ISSUER,
  PUBLIC_URL,
  RESOURCE_API_URL,
} from "../config/env";

/** URLs come from env (see config/env.ts) so the same code runs locally,
 * in Docker Compose, and on a public host. */
const CLIENT_ID = "sp-web-app";
/** Must also be registered on the IdP (its SP_REDIRECT_URIS). */
const REDIRECT_URI = `${PUBLIC_URL}/api/exercise/callback`;
const RESOURCE_API = RESOURCE_API_URL;
/** Over https (a real deployment) the session cookie must be Secure. */
const SECURE_COOKIES = PUBLIC_URL.startsWith("https://");

const JWKS = createRemoteJWKSet(
  new URL(`${IDP_BASE_URL}/.well-known/jwks.json`),
);

/** In-memory store keyed by `state`, tracking the PKCE verifier + nonce for
 * each in-flight login attempt. In a real multi-instance deployment this
 * would need to live in a shared store (Redis, etc.) rather than local
 * memory — noted in the README.
 */
const pendingLogins = new Map();

/** Very simple in-memory "sessions" — maps a random session id to the user's
 *  tokens. In a real app this might be a signed cookie or a server session store.
 */
const sessions = new Map();

const base64Url = (buffer: Buffer) => {
  return buffer.toString("base64url");
};

export const LoginService = {
  base64Url,
  IDP_ISSUER,
  IDP_BASE_URL,
  CLIENT_ID,
  REDIRECT_URI,
  pendingLogins,
  JWKS,
  sessions,
  RESOURCE_API,
  SECURE_COOKIES,
};
