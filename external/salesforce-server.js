/**
 * A minimal mock of Salesforce, for local work and CI. It copies the URLs and
 * response shapes of the real thing, so exercise-api runs the same code against
 * either one; only the SF_* env values change.
 *
 * Not simulated: permissions, governor limits, and real quotas. Everything is
 * in memory, so a restart invalidates every token.
 */

const express = require("express");
const crypto = require("crypto");

const app = express();

app.use(express.urlencoded({ extended: true })); // OAuth token requests are form-encoded

/** Hosts like Render assign PORT; locally it's 4100. PORT=0 picks a free port (tests). */
const PORT = process.env.PORT ? Number(process.env.PORT) : 4100;
/** Fake credentials. They match exercise-api's defaults in src/config/env.ts. */
const CLIENT_ID = process.env.SF_CLIENT_ID || "mock-client-id";
const CLIENT_SECRET = process.env.SF_CLIENT_SECRET || "mock-client-secret";

const DAILY_API_LIMIT = 15000;
let apiCallsUsed = 0;

/** Access tokens that are currently valid. */
const tokens = new Set();

/** OAuth 2.0 client credentials flow: app id + secret in, access token out.
 * No user or browser is involved, unlike the login flow in idp-server.js. */
app.post("/services/oauth2/token", (req, res) => {
  const { grant_type, client_id, client_secret } = req.body ?? {};

  if (grant_type !== "client_credentials")
    return res.status(400).json({
      error: "unsupported_grant_type",
      error_description: "grant type not supported",
    });
  if (client_id !== CLIENT_ID)
    return res.status(400).json({
      error: "invalid_client_id",
      error_description: "client identifier invalid",
    });
  if (client_secret !== CLIENT_SECRET)
    return res.status(400).json({
      error: "invalid_client",
      error_description: "invalid client credentials",
    });

  const accessToken = `mock-${crypto.randomBytes(24).toString("hex")}`;
  tokens.add(accessToken);
  console.log("[SF] Issued an access token");

  // No expires_in: clients find out a token has expired by getting a 401.
  res.json({
    access_token: accessToken,
    instance_url:
      process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`,
    token_type: "Bearer",
    scope: "api",
    issued_at: String(Date.now()),
  });
});

const requireToken = (req, res, next) => {
  const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");

  if (!tokens.has(token)) {
    console.log("[SF] Rejected an expired or invalid token");
    // Salesforce REST errors are an ARRAY, unlike its OAuth errors above.
    return res.status(401).json([
      {
        message: "Session expired or invalid",
        errorCode: "INVALID_SESSION_ID",
      },
    ]);
  }

  apiCallsUsed++;
  next();
};

app.get("/services/data/:version/limits", requireToken, (req, res) => {
  res.json({
    DailyApiRequests: {
      Max: DAILY_API_LIMIT,
      Remaining: DAILY_API_LIMIT - apiCallsUsed,
    },
  });
});

/** Mock-only: expires every token, to watch exercise-api recover from a 401. */
app.post("/mock/expire-tokens", (req, res) => {
  const expired = tokens.size;
  tokens.clear();
  res.json({ expired });
});

const server = app.listen(PORT, () => {
  console.log(`mock Salesforce running at http://localhost:${server.address().port}`);
});
