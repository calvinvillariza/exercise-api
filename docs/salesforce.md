# Salesforce

How exercise-api works with Salesforce, and how to change what's inside the org.

- [API demo](#api-demo)
- [Use a real org](#use-a-real-org)
- [Resetting the demo](#resetting-the-demo)
- [Portfolio visitors](#portfolio-visitors)
- [What's in `salesforce/`](#whats-in-salesforce)
- [Deploy to the org](#deploy-to-the-org)
- [Download changes from the org](#download-changes-from-the-org)
- [Remove something from the org](#remove-something-from-the-org)

The endpoints are listed in the [README](../README.md#api).

## API demo

`GET /api/exercise/salesforce/status` connects to Salesforce server-to-server, using the OAuth 2.0 client credentials flow (no user or browser involved). By default it talks to a mock, `external/salesforce-server.js`, on port 4100:

```bash
node external/salesforce-server.js
npm run dev
curl http://localhost:8686/api/exercise/salesforce/status
```

What `src/services/salesforce.service.ts` demonstrates:

- **Token reuse:** one token serves every request, and concurrent requests without a token share a single token call.
- **Refresh on 401:** the token response doesn't say when it expires, so a `401` triggers one new token and one retry. To see it, run `curl -X POST http://localhost:4100/mock/expire-tokens`, wait 30s for the cached status to expire, and call the endpoint again.
- **SOQL injection:** the query endpoint has no bind parameters, so `?company=` is escaped before it goes into the query (`src/helpers/soql.helper.ts`).
- **Quota protection:** the plain list is cached, and searches have their own tighter rate limit, because every search uses up daily API quota.
- **Safe retries:** `POST /leads` upserts by an External ID (the client's `requestId`), so a retry after a timeout updates the same Lead instead of adding another.
- **Visible limits:** 5 demo requests per hour per visitor, and 20 per UTC day for everyone. `GET /leads/limits` shows what's left, every successful `POST` repeats it, and a `429` says when to try again. The daily count is read from Salesforce, so a restart doesn't reset it.
- **Live updates:** `src/services/leadStream.service.ts` subscribes to Lead changes (Change Data Capture) through Salesforce's gRPC Pub/Sub API. Browsers that send `{ "type": "watch-leads" }` over the WebSocket get `leads-live` and `leads-changed` messages, then reload the list. Messages carry no lead data. After a disconnect it reconnects and pages reload, so no replay position has to be stored.
- **Token privacy:** the token stays out of the shared cache, because `/cache/debug-dump` is public.

## Use a real org

To use a real org, set these (see [`.env.example`](../.env.example)):

| Variable             | Default                          | Purpose                              |
| -------------------- | -------------------------------- | ------------------------------------ |
| `SF_LOGIN_URL`       | `http://localhost:4100`          | The org's My Domain URL              |
| `SF_CLIENT_ID`       | `mock-client-id`                 | External Client App consumer key     |
| `SF_CLIENT_SECRET`   | `mock-client-secret`             | External Client App consumer secret  |
| `SF_API_VERSION`     | `v66.0`                          | REST API version                     |
| `SF_PUBSUB_ENDPOINT` | `api.pubsub.salesforce.com:7443` | Pub/Sub API address for live updates |

`POST /leads` needs the custom field `External_Id__c` on Lead. Deploying [`salesforce/`](#deploy-to-the-org) creates it.

Live updates need a real org, with **Lead** selected under Setup → **Change Data Capture**. They stay off when using the mock.

## Resetting the demo

```bash
curl -X POST http://localhost:8686/api/exercise/salesforce/reset
```

This deletes every Lead that has an `External_Id__c` (the ones created through this API) and restores the hourly and daily limits. Leads added directly in Salesforce are kept.

Anyone can call it, so visitors aren't stuck when the daily limit is used up. It's limited to 5 resets per hour per visitor, because looping create and reset would otherwise use up the org's daily API quota.

## Portfolio visitors

`POST /visitors` stores people who leave their details on the portfolio. This is personal data, so it's handled differently from the public Leads demo:

- **Separate private object:** `Portfolio_Visitor__c`, not Lead. "Reset demo" can't delete it and the Leads list can't show it.
- **Protected:** reading visitors needs an access code. They never enter the cache or the logs (only Salesforce's error code is logged).
- **Limits:** 5 entries per hour per person, 20 per UTC day, and 1,000 stored at once.
- **Deleted after 90 days:** the Apex class `VisitorCleanup` runs daily. The portfolio's privacy note promises this, so change both together.

**Viewing them on the portfolio.** Open `/dashboard` on the portfolio site and enter the access code. It isn't linked from the menu, and it asks for the code on every visit. The API compares it with `DASHBOARD_ACCESS_CODE`:

- **Where to set it:** on Render, in the API service under **Environment**. Never in the client, whose code is public.
- **Use at least 8 characters, and random ones.** The code is the only protection. If it's missing or shorter, the dashboard is switched off. `openssl rand -base64 18` makes a good one.
- **Locally,** put it in `.env`, then run `docker compose -f docker-compose.dev.yml up -d` so the container gets it. Without it, the code is `local-dev-code`.
- **To change it,** edit the variable on Render. The old code stops working once the API restarts.
- **Wrong codes:** 5 in 15 minutes block that address, and 50 in an hour from everyone block the page for all.

**Viewing them in Salesforce.** Log in to Salesforce, then open the **Portfolio Visitors** dashboard (App Launcher → Dashboards → All Folders → Portfolio Visitors) and click **Refresh**. To delete one person's entry on request, open the **Portfolio Visitors** tab.

## What's in `salesforce/`

[`salesforce/`](../salesforce/) is a separate Salesforce CLI project, deployed to the org rather than with this API. Everything is in `force-app/main/default/`:

| Folder                     | What it creates in the org                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `classes/`                 | Apex code. `LeadRatingService` rates demo requests, `VisitorCleanup` deletes old visitors, and `VisitorSetup` runs after each deploy |
| `triggers/`                | `LeadTrigger`, which runs whenever leads are inserted                                                                                |
| `objects/`                 | The `Portfolio_Visitor__c` object, and `External_Id__c` on Lead                                                                      |
| `reports/`, `dashboards/`  | The Portfolio Visitors dashboard and the reports behind it                                                                           |
| `permissionsets/`, `tabs/` | Access to visitors, and their tab in the menu                                                                                        |
| `settings/`                | Lets a deploy update Apex that has a scheduled job                                                                                   |

**Lead rating.** `LeadRatingService` sets **Rating** on demo requests: Hot if the company already has a lead, otherwise Warm. The mock copies this rule.

**The `-meta.xml` files** describe org setup as text, so it can be reviewed in Git and deployed. Apex is the exception: its code is in the `.cls` or `.trigger` file, and the XML next to it only holds the API version and status. `__c` at the end of a name means it's custom, not built into Salesforce.

## Deploy to the org

**Automatic.** [`salesforce.yml`](../.github/workflows/salesforce.yml) runs when something in `salesforce/` changes:

- **Pull request to `main`:** checks everything and runs the Apex tests in the org, saving nothing.
- **Merge to `main`:** runs the same tests, deploys only if they pass, then runs `VisitorSetup`.

It logs in the same way the API does, so it needs the same three values as GitHub repository secrets. Each command asks for the value:

```bash
gh secret set SF_LOGIN_URL
gh secret set SF_CLIENT_ID
gh secret set SF_CLIENT_SECRET
```

**From your computer.** First install the CLI and log in, once:

```bash
npm install --global @salesforce/cli
# Opens a browser
sf org login web --alias exercise --instance-url https://<your-domain>.my.salesforce.com
```

Then:

```bash
cd salesforce

# Check only: saves nothing. Useful before you push
sf project deploy start --dry-run -o exercise -d force-app --test-level RunLocalTests

# Deploy
sf project deploy start -o exercise -d force-app --test-level RunLocalTests

# After a deploy: assigns the permission set and schedules the daily cleanup,
# which a deploy can't do. Safe to repeat
echo "VisitorSetup.run();" | sf apex run -o exercise
```

To confirm a deploy, open Setup → **Apex Triggers** and check that `LeadTrigger` is active.

## Download changes from the org

Visual things like the dashboard are easier to edit in Salesforce than in XML. Afterwards, download the new version so that Git has it too.

> **Commit what you download.** The next deploy replaces what's in the org with the version in Git, so a change made only in Salesforce would be lost.

Downloading overwrites your local files, so commit or stash your own edits first.

```bash
cd salesforce

# The dashboard
sf project retrieve start -o exercise -m Dashboard:Portfolio_Visitors/Portfolio_Visitors

# One of its reports
sf project retrieve start -o exercise -m Report:Portfolio_Visitors/Newest_Visitors

# See what changed, then commit it
git diff .
```

The pattern is `-m <Type>:<Name>`. Repeat `-m` to download several things at once. Reports and dashboards also need their folder in the name:

| To download                           | Use                                               |
| ------------------------------------- | ------------------------------------------------- |
| Dashboard                             | `Dashboard:Portfolio_Visitors/Portfolio_Visitors` |
| Report                                | `Report:Portfolio_Visitors/<report name>`         |
| Object with its fields and list views | `CustomObject:Portfolio_Visitor__c`               |
| Permission set                        | `PermissionSet:Portfolio_Visitors`                |
| Apex class                            | `ApexClass:VisitorCleanup`                        |
| Apex trigger                          | `ApexTrigger:LeadTrigger`                         |

To look up the names in the org:

```bash
sf org list metadata -o exercise -m ApexClass
sf org list metadata -o exercise -m Report --folder Portfolio_Visitors
```

## Remove something from the org

Deleting the files and merging does not remove them from the org, because a deploy only adds and updates. This removes the lead rating from both the org and your local folder:

```bash
cd salesforce
sf project delete source -o exercise -m ApexTrigger:LeadTrigger -m ApexClass:LeadRatingService -m ApexClass:LeadRatingServiceTest
```
