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
app.use(express.json());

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
    id: "https://login.salesforce.com/id/00D000000000000AAA/005000000000000AAA",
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

/** Fake people only. Newest first, like the query's ORDER BY. */
const LEADS = [
  { Name: "Ana Reyes", Company: "Acme Corp", Status: "Open - Not Contacted" },
  {
    Name: "Sam O'Brien",
    Company: "O'Brien & Sons",
    Status: "Working - Contacted",
  },
  { Name: "Kim Lee", Company: "100% Laptops", Status: "Open - Not Contacted" },
].map((lead, i) => ({
  Id: `00Q00000000000${i + 1}AAA`,
  Rating: null,
  ...lead,
}));

/** Never reused, even after leads are deleted. */
let nextId = LEADS.length + 1;

/** Understands only the one query exercise-api sends, not SOQL in general.
 * The string literal must be fully escaped, so an injected quote fails to
 * match and gets MALFORMED_QUERY. */
const LEAD_QUERY =
  /^SELECT Id, Name, Company, Status, Rating FROM Lead(?: WHERE Company LIKE '%((?:[^'\\]|\\.)*)%')? ORDER BY CreatedDate DESC LIMIT (\d+)$/;

/** The other supported query: demo requests created since a time. */
const COUNT_QUERY =
  /^SELECT COUNT\(\) FROM Lead WHERE External_Id__c != null AND CreatedDate >= (\S+)(?: AND External_Id__c != '([0-9a-f-]+)')?$/;

/** Portfolio visitors: kept apart from leads, like the real custom object. */
const VISITORS = [];
const VISITOR_LIST_QUERY =
  /^SELECT Id, Name, Company__c, Email__c, CreatedDate FROM Portfolio_Visitor__c ORDER BY CreatedDate DESC LIMIT (\d+)$/;
const VISITOR_COUNT_QUERY =
  /^SELECT COUNT\(\) FROM Portfolio_Visitor__c WHERE External_Id__c != '([0-9a-f-]+)'(?: AND CreatedDate >= (\S+))?$/;

app.get("/services/data/:version/query", requireToken, (req, res) => {
  const list = VISITOR_LIST_QUERY.exec(String(req.query.q ?? ""));
  if (list) {
    const records = [...VISITORS]
      .reverse()
      .slice(0, Number(list[1]))
      .map(({ Id, Name, Company__c, Email__c, createdAt }) => ({
        Id,
        Name,
        Company__c,
        Email__c: Email__c ?? null,
        CreatedDate: new Date(createdAt).toISOString().replace("Z", "+0000"),
      }));
    return res.json({ totalSize: records.length, done: true, records });
  }

  const visitors = VISITOR_COUNT_QUERY.exec(String(req.query.q ?? ""));
  if (visitors) {
    const since = visitors[2] ? Date.parse(visitors[2]) : 0;
    const totalSize = VISITORS.filter(
      (v) => v.External_Id__c !== visitors[1] && v.createdAt >= since,
    ).length;
    return res.json({ totalSize, done: true, records: [] });
  }

  const ids =
    /^SELECT Id FROM Lead WHERE External_Id__c != null LIMIT (\d+)$/.exec(
      String(req.query.q ?? ""),
    );
  if (ids) {
    const records = LEADS.filter((l) => l.External_Id__c)
      .slice(0, Number(ids[1]))
      .map(({ Id }) => ({ Id }));
    return res.json({ totalSize: records.length, done: true, records });
  }

  const count = COUNT_QUERY.exec(String(req.query.q ?? ""));
  if (count) {
    const totalSize = LEADS.filter(
      (l) =>
        l.External_Id__c &&
        l.External_Id__c !== count[2] &&
        l.createdAt >= Date.parse(count[1]),
    ).length;
    return res.json({ totalSize, done: true, records: [] });
  }

  const match = LEAD_QUERY.exec(String(req.query.q ?? ""));

  if (!match)
    return res.status(400).json([
      {
        message:
          "unexpected token (this mock supports only exercise-api's queries)",
        errorCode: "MALFORMED_QUERY",
      },
    ]);

  // Undo the escaping, then match like SOQL's LIKE does: ignoring case.
  const company = (match[1] ?? "").replace(/\\(.)/g, "$1").toLowerCase();
  const records = LEADS.filter((l) => l.Company.toLowerCase().includes(company))
    .slice(0, Number(match[2]))
    .map((lead) => ({
      attributes: {
        type: "Lead",
        url: `/services/data/${req.params.version}/sobjects/Lead/${lead.Id}`,
      },
      Id: lead.Id,
      Name: lead.Name,
      Company: lead.Company,
      Status: lead.Status,
      Rating: lead.Rating,
    }));

  res.json({ totalSize: records.length, done: true, records });
});

/** Deletes up to 200 records, reporting success for each one. */
app.delete(
  "/services/data/:version/composite/sobjects",
  requireToken,
  (req, res) => {
    const ids = String(req.query.ids ?? "").split(",");

    if (ids.length > 200)
      return res
        .status(400)
        .json([{ message: "too many ids", errorCode: "EXCEEDED_ID_LIMIT" }]);

    res.json(
      ids.map((id) => {
        const index = LEADS.findIndex((l) => l.Id === id);
        if (index === -1)
          return {
            id,
            success: false,
            errors: [{ statusCode: "ENTITY_IS_DELETED", message: "deleted" }],
          };
        LEADS.splice(index, 1);
        return { id, success: true, errors: [] };
      }),
    );
  },
);

/** Upsert by External ID: 201 when created, 200 when it already existed. */
app.patch(
  "/services/data/:version/sobjects/Lead/External_Id__c/:externalId",
  requireToken,
  (req, res) => {
    const { FirstName, LastName, Company } = req.body ?? {};

    if (!LastName || !Company)
      return res.status(400).json([
        {
          message: "Required fields are missing: [LastName, Company]",
          errorCode: "REQUIRED_FIELD_MISSING",
          fields: ["LastName", "Company"],
        },
      ]);

    const { externalId } = req.params;
    const values = {
      Name: [FirstName, LastName].filter(Boolean).join(" "),
      Company,
    };
    let lead = LEADS.find((l) => l.External_Id__c === externalId);
    const created = !lead;

    if (lead) {
      Object.assign(lead, values);
    } else {
      lead = {
        Id: `00Q${String(nextId++).padStart(12, "0")}AAA`,
        ...values,
        Status: "Open - Not Contacted",
        // Same rule as the Apex trigger (salesforce/, LeadRatingService).
        Rating: LEADS.some(
          (l) => l.Company.toLowerCase() === Company.toLowerCase(),
        )
          ? "Hot"
          : "Warm",
        External_Id__c: externalId,
        createdAt: Date.now(),
      };
      LEADS.unshift(lead);
    }

    res
      .status(created ? 201 : 200)
      .json({ id: lead.Id, success: true, errors: [], created });
  },
);

app.patch(
  "/services/data/:version/sobjects/Portfolio_Visitor__c/External_Id__c/:externalId",
  requireToken,
  (req, res) => {
    const { Name, Company__c, Email__c } = req.body ?? {};

    if (!Name || !Company__c)
      return res.status(400).json([
        {
          message: "Required fields are missing: [Name, Company__c]",
          errorCode: "REQUIRED_FIELD_MISSING",
          fields: ["Name", "Company__c"],
        },
      ]);
    // Like the real thing, the message repeats the address. Tests use this to
    // check that exercise-api doesn't log it.
    if (Email__c && Email__c.endsWith(".invalid"))
      return res.status(400).json([
        {
          message: `Email: invalid email address: ${Email__c}`,
          errorCode: "INVALID_EMAIL_ADDRESS",
          fields: ["Email__c"],
        },
      ]);

    const { externalId } = req.params;
    let visitor = VISITORS.find((v) => v.External_Id__c === externalId);
    const created = !visitor;

    if (!visitor) {
      visitor = {
        Id: `a00${String(VISITORS.length + 1).padStart(12, "0")}AAA`,
        External_Id__c: externalId,
        createdAt: Date.now(),
      };
      VISITORS.push(visitor);
    }
    Object.assign(visitor, { Name, Company__c, Email__c });

    res
      .status(created ? 201 : 200)
      .json({ id: visitor.Id, success: true, errors: [], created });
  },
);

/** Mock-only: what was stored, without needing the access code. */
app.get("/mock/visitors", (req, res) => res.json(VISITORS));

/** Mock-only: expires every token, to watch exercise-api recover from a 401. */
app.post("/mock/expire-tokens", (req, res) => {
  const expired = tokens.size;
  tokens.clear();
  res.json({ expired });
});

const server = app.listen(PORT, () => {
  console.log(
    `mock Salesforce running at http://localhost:${server.address().port}`,
  );
});
