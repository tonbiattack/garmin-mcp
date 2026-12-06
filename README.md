# garmin-mcp

A remote MCP server that gives Claude (web, desktop, mobile and Claude Code), or any MCP client, read-only access to your Garmin Connect data. It uses Garmin's [official Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api): no Garmin password, no scraping. It runs on Cloudflare Workers with the [Agents SDK](https://developers.cloudflare.com/agents/) and is protected by OAuth 2.1.

Everyone deploys it to their own Cloudflare account with their own Garmin key: it is a single-user server (see [Deployment](#deployment)).

## Contents

- [How it works](#how-it-works)
- [Tools and prompts](#tools-and-prompts)
- [Repository layout](#repository-layout)
- [Configuration](#configuration)
- [Local development](#local-development)
- [Tests, CI and evals](#tests-ci-and-evals)
- [Deployment](#deployment)
- [Connecting a client](#connecting-a-client)
- [Google Drive sync (optional)](#google-drive-sync-optional)
- [Operations](#operations)
- [Security](#security)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## How it works

```
MCP client  ──OAuth 2.1──▶ garmin-mcp Worker ─┬─ /authorize       consent page, behind Cloudflare Access
(Claude, Cursor…)                              ├─ /token, /register, /.well-known/*   OAuth server (OAuthProvider)
                                               ├─ /sync, /oauth/google   optional Drive sync, also behind Access
                                               └─ /mcp            MCP server (Streamable HTTP, stateless)
                                                                   └─▶ personal.connectapi.garmin.com
```

1. **The client connects to `/mcp`.** Without a token it gets a `401` pointing to the OAuth metadata (`/.well-known/oauth-protected-resource/mcp`).
2. **The client registers itself**, through dynamic client registration (`/register`) or a Client ID Metadata Document, and opens `/authorize` in the browser.
3. **You sign in and approve.** [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) protects `/authorize`: it asks for a one-time code sent to your email before the page loads, and only your address is allowed. The consent page then shows which application is asking and where the token will be sent, and you click *Allow*. The server has exactly one user: you.
4. **The client gets its tokens:** a 1-hour access token and a refresh token. The refresh token lasts as long as you use the client at least once a month, for up to a year.
5. **The server calls Garmin.** On each tool call it exchanges your Personal API key for a 24-hour Garmin token, caches it in memory and in KV, and calls the API.

The Garmin key never leaves the Worker: MCP clients only receive OAuth tokens issued by this server.

On top of forwarding API calls, the server shapes the responses so a model reads them well:

- **Long ranges:** date ranges are split into the windows each endpoint allows (28 days for steps and stress, 31 for sleep or Body Battery, 1 year for daily summaries) and the results are merged.
- **Compact views:** activity search and the daily and sleep histories return one row of key metrics by default; `detail=full` returns Garmin's complete response.
- **Aggregation:**
  - Daily, sleep and weigh-in histories average by week or month (`period`).
  - Activity search totals by period and sport (`groupBy`), merging subtypes: street, trail and treadmill running all count as running.
- **Clean output:**
  - Nulls and social noise are dropped.
  - Epoch timestamps become ISO 8601 and decimals are rounded.
  - Sample arrays are left out unless requested (`includeSamples`), and each result is capped at about 100,000 characters.
- **Fixed units:** Garmin sends weight and body composition in grams although its reference says kilograms; the server returns kilograms.
- **Decoded FIT files:** `garmin_get_activity_fit` downloads the original ZIP and decodes it with Garmin's [official FIT SDK](https://github.com/garmin/fit-javascript-sdk). It returns sessions, laps, per-kilometre splits computed from every record (pace, average heart rate, cadence, power and ascent), Garmin's own splits, time in zones and, on request, the timeline. Long runs stay within one result: `sampleSeconds` averages the timeline into per-minute or per-five-minute buckets (moving time and distance covered, plus time-weighted heart rate, pace, cadence, power, altitude and ascent), and `window` restricts the timeline to an elapsed-time or distance range, such as the second half or the last 5 km. Pauses (gaps over 30 s) are left out of split and bucket time and distance.
- **Actionable errors:** Garmin failures (expired key, invalid range, 429…) reach the model as tool errors that say how to fix them.
- **"Today" in your time zone:** set by `TIMEZONE`. The server instructions include today's date and weekday.
- **Optional Drive export:** an hourly cron can write daily, activity, weekly and monthly Markdown/JSON/CSV files to a private Google Drive folder, so ChatGPT's Drive app (or any tool) can read the data without a custom MCP connection. Off until you enable it; see [Google Drive sync](#google-drive-sync-optional).

## Tools and prompts

There is one tool per Personal API endpoint (26), with every documented parameter. All of them are read-only (`readOnlyHint`).

| Tool | Returns | Garmin endpoint |
|---|---|---|
| **Daily** | | |
| `garmin_get_daily_summary` | One whole day: steps, calories, floors, intensity minutes, heart rate, stress, Body Battery, SpO2, respiration, hydration | `usersummary/daily` |
| `garmin_get_daily_summaries` | A summary per day for a range, or weekly or monthly averages | `v2/dailysummaries` |
| `garmin_get_steps` | Steps, distance and goal per day | `stats/steps/daily` |
| `garmin_get_stress` | Daily stress (0-100) | `stats/stress/daily` |
| `garmin_get_hydration` | Logged water, goal and estimated sweat loss | `stats/hydration/daily` |
| `garmin_get_heart_rate` | One day's heart rate: resting, min/max, 7-day average and, optionally, the full timeline | `wellness/dailyHeartRate` |
| `garmin_get_spo2` | One day's pulse oximetry and hourly averages | `wellness/daily/spo2acclimation` |
| `garmin_get_body_battery` | Body Battery per day, with `chunks` for min and max per interval (e.g. hourly) | `wellness/bodyBattery/reports/daily` |
| **Sleep and HRV** | | |
| `garmin_get_sleep` | One night: stages, score, sleep need, heart rate, stress, SpO2 | `sleep/dailySleep` |
| `garmin_get_sleep_history` | The nights in a range, or weekly or monthly averages | `sleep/dailySleepSummariesByDate` |
| `garmin_get_hrv` | Overnight HRV: average, baseline and status | `hrv-service/hrv/{date}` |
| `garmin_get_hrv_history` | HRV per day for a range | `hrv-service/hrv/daily` |
| **Activities** | | |
| `garmin_search_activities` | Search with every Garmin filter; with `groupBy`, totals per week, month or range and sport | `activitylist-service/activities/search` |
| `garmin_get_activity` | Full summary of one activity and its splits | `activity-service/activity/{id}` |
| `garmin_get_activity_workouts` | Structured workout performed during the activity | `activity-service/activity/{id}/workouts` |
| `garmin_get_activity_fit` | The decoded FIT file: sessions, laps, per-km splits, zones and, on request, a raw or sampled timeline | `download-service/files/activity/{id}` |
| `garmin_get_wellness_activities` | Wellness activities in a range | `wellnessactivity-service/activity/summary/range` |
| **Body** | | |
| `garmin_get_weight` | Weight summary per day, range average and neighbouring weigh-ins | `weight-service/weight/range` |
| `garmin_get_weigh_ins` | Every weigh-in with body composition, or weekly or monthly averages with min and max | `weight-service/weight/all` |
| `garmin_get_weight_goals` | Weight goals | `goal-service/goal/user/effective/weightgoal` |
| `garmin_get_fitness_age` | Fitness age and its components | `fitnessage-service/fitnessage/v2` |
| `garmin_get_heart_rate_zones` | Heart rate zones configured per sport | `biometric-service/heartRateZones/v2` |
| **Other** | | |
| `garmin_get_nutrition` | Logged meals, goals and totals | `nutrition-service/food/logs` |
| `garmin_get_menstrual_cycle` | Menstrual cycle summary | `periodichealth-service/menstrualcycle/summary` |
| `garmin_get_menstrual_cycle_day` | Menstrual cycle detail for one day | `periodichealth-service/menstrualcycle/dayview` |
| `garmin_get_profile_settings` | Units, time zone and profile preferences | `userprofile-service/userprofile/settings` |

Prompts (shortcuts that clients show as commands):

- `readiness_check`: how ready am I to train today? Combines sleep, HRV, Body Battery, resting heart rate, stress and recent load.
- `training_review`: a review of recent weeks of training (volume, intensity, recovery).

## Repository layout

```
src/
  index.ts              Entry point: OAuthProvider protects /mcp and serves /authorize
  env.d.ts              Types for the bindings OAuthProvider adds at runtime
  auth/authorize.ts     Consent page, served only to requests that passed Cloudflare Access
  auth/access.ts        Owner check shared by /authorize and the sync routes
  garmin/
    client.ts           Personal API client: key exchange, token cache, errors
    dates.ts            Dates: "today" per time zone, range windows
    fit.ts              FIT unzipping and decoding, distance splits
  mcp/
    server.ts           MCP server: instructions, tool and prompt registration
    context.ts          Shared schemas (dates, ranges) and range splitting
    result.ts           Response formatting: cleanup, timestamps, size cap, errors
    summaries.ts        Compact views and aggregations (period, groupBy)
    tools/              Tools by area: daily, sleep, activities, body, profile
  sync/
    google.ts           Google OAuth: consent URL, code exchange, refresh, revoke
    drive.ts            Drive v3 client: folders, idempotent text upload, retries
    format.ts           Markdown/JSON/CSV renderers and GPS sanitisation
    engine.ts           Backfill, incremental sync, cursors, partial failure
    state.ts            Sync state and best-effort lock in SYNC_KV
    routes.ts           /sync and /oauth/google routes, owner-only setup page
test/                   Vitest suite running inside workerd (Garmin mocked)
evals/                  Synthetic prompts and a runner to test with real Claude
docs/quickstart.ja.md   Japanese step-by-step self-hosting guide
docs/garmin-personal-api.md  Garmin API onboarding, restrictions and data availability
docs/chatgpt-connector.md    ChatGPT plan/platform support and setup
docs/google-drive-sync.ja.md Japanese Google Drive sync setup
docs/heart-rate-zones.ja.md  How Garmin's zones are recorded and read (Japanese)
docs/kv-writes.ja.md    Workers KV write budget and the measures that keep it under 200/day (Japanese)
.github/workflows/      CI: typecheck and tests on every push and PR
wrangler.jsonc          Worker configuration: bindings, variables, required secrets
worker-configuration.d.ts  Types generated with `pnpm cf-typegen`
```

## Configuration

### Secrets

They live in `.env` locally and as Worker secrets in production. They never go to git.

| Name | What it is | Where to get it |
|---|---|---|
| `GARMIN_API_KEY` | The Personal API key of your Garmin Connect account. The server exchanges it for 24-hour tokens. | In [Garmin Connect → Personal API](https://connect.garmin.com/app/settings/personalApiToken), signed in on the web: *Create Key*, accept the terms and pick an expiry (30, 90, 180 days or 1 year). It is shown **only once**. Only one key can be active: creating another requires deleting the current one. |
| `ACCESS_AUD` | Audience (AUD) tag of the Cloudflare Access application that protects `/authorize`, `/sync` and `/oauth/google`. The Worker only serves the consent page to requests Access authenticated for this application, so nothing else can approve clients. It is not secret, but it is specific to your account. | Zero Trust → Access → Applications → your application → *Overview* (see [Cloudflare Access](#cloudflare-access)). Locally, keep `local-dev`. |
| `GOOGLE_CLIENT_ID` | Optional. OAuth client ID of a Google Cloud **Web application**, used only for Drive sync. Without it the sync routes answer "not configured" and MCP keeps working. | Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID → Web application. Add `https://garmin-mcp.<subdomain>.workers.dev/oauth/google/callback` as an authorized redirect URI. See [docs/google-drive-sync.ja.md](docs/google-drive-sync.ja.md). |
| `GOOGLE_CLIENT_SECRET` | Optional. The matching client secret. | Same OAuth client as above. |
| `GOOGLE_DRIVE_FOLDER_ID` | Optional. Id of a folder **created by this app** (for example after moving it). With `drive.file` the app cannot write to an arbitrary pre-existing folder. | Usually leave empty: the first sync creates a private `Garmin` folder. |

### Garmin API access

The Personal API is intended for your own account, not for a shared service. Garmin's [FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/) says it is "not intended for commercial applications serving multiple end users". Each person deploys this server with their own key.

The full guide — onboarding, confirmed restrictions, endpoint coverage and the verification status of every claim — is in [docs/garmin-personal-api.md](docs/garmin-personal-api.md).

| Data | Status |
|---|---|
| Activities, activity details and structured workouts | Tools and tests; real-account completeness unverified |
| Activity FIT file: sessions, laps, per-km splits, zones, timeline | Decoder tested with synthetic FIT; verified against real files and Garmin Connect's zone display (2026-11-29) |
| Sleep stages and score, HRV, daily summary, steps, stress, Body Battery, SpO2, hydration | Tools and tests (Garmin mocked); real data unverified |
| Weight and body composition, fitness age, HR zones, nutrition, menstrual cycle, profile | HR zones (`heartRateZones/v2`) verified with a real key (200, per-sport settings); the rest tools and tests only |
| Training Readiness, race predictions, devices, gear, courses, workout upload, webhooks | Not in the Personal API |
| VO2 max (`maxmet`) | Verified with a real key (200, 4 entries); no tool here yet |

The Swagger reference lists 28 GET endpoints (this server has a tool for 26). Endpoint availability can differ by account, device and region: test with your own key before relying on a metric.

### Variables

Set in `wrangler.jsonc`, under `vars`. They are not secret.

| Name | Value | Purpose |
|---|---|---|
| `GARMIN_REGION` | `global` | `global` uses `personal.connectapi.garmin.com`; `cn` uses the Garmin Connect China endpoint. |
| `TIMEZONE` | `Asia/Tokyo` | IANA time zone used to resolve "today" when a tool gets no date. Change it to your own zone. |
| `SYNC_BACKFILL_DAYS` | `90` | Days of history the first Drive sync walks back through. |
| `SYNC_MAX_DAYS_PER_RUN` | `3` | Daily files per invocation, to stay inside Workers CPU and subrequest limits. |
| `SYNC_MAX_ACTIVITIES_PER_RUN` | `1` | Activities (and FIT decodes) per invocation. |
| `SYNC_RECENT_DAYS` | `7` | Days, including today, treated as the recent window. Today and this window are processed before older backfill. |
| `SYNC_BACKFILL_EVERY` | `4` | Give the oldest unsynced backfill one fairness turn every N activity runs. |
| `SYNC_SUMMARY_DAYS` | `90` | Activity window for the weekly and monthly summaries. |
| `SYNC_INCLUDE_GPS` | `false` | Keep GPS coordinates and location names in the Drive output. |
| `SYNC_INCLUDE_TIMELINE` | `false` | Include the FIT record timeline (sampled every 60 s) in the details JSON. |
| `SYNC_DRIVE_FOLDER` | `Garmin` | Name of the private folder the app creates in My Drive. |

### Bindings

| Binding | Type | Purpose |
|---|---|---|
| `OAUTH_KV` | KV namespace (`garmin-mcp-oauth-kv`) | OAuth state: registered clients, granted consents and tokens (stored only as hashes, with their data encrypted). It also caches the Garmin token so every Worker instance shares it. |
| `SYNC_KV` | KV namespace (`garmin-mcp-sync-kv`) | Sync state, Google refresh token, Drive folder ids and the best-effort run lock. Created on the first deploy that includes it. |

### Cloudflare Access

`/authorize` is protected by a self-hosted Access application, so only you can approve clients. It has no password to leak or brute-force: Access signs you in with a one-time code sent to your email.

1. In the Cloudflare dashboard, open **Zero Trust**. The first time, it asks you to pick a team name.
2. Go to **Access → Applications → Add an application → Self-hosted**:
   - **Domain:** `garmin-mcp.<your-subdomain>.workers.dev`, path `authorize`. Only that path is protected; `/mcp`, `/token`, `/register` and the metadata must stay reachable for MCP clients.
   - **Login method:** *One-time PIN*, the only one enabled, with *instant auth* so you skip the provider screen.
   - **Policy:** *Allow*, include *Emails* → your email address.
   - **Session duration:** 24 hours is a good default.
3. Optional Drive sync: add two more public hostnames to the same application, `garmin-mcp.<your-subdomain>.workers.dev/sync` and `.../oauth/google`. The sync routes fail closed (403) without this Access identity.
4. Copy the application's **Application Audience (AUD) tag** and store it as `ACCESS_AUD`.

`wrangler dev` simulates Access with the `access.dev` block in `wrangler.jsonc`, so locally `ACCESS_AUD=local-dev` and no sign-in is needed.

### Environment files

| File | In git | Contents |
|---|---|---|
| `.env.example` | yes | Template with the keys documented and empty |
| `.env` | no | Your local secrets. `wrangler dev` loads them and a deploy can upload them (`--secrets-file .env`). |

## Local development

You need Node 26 (`fnm use` reads `.node-version`) and pnpm, at the version pinned by `packageManager`.

```bash
pnpm install
```

```bash
cp .env.example .env
```

Fill in `GARMIN_API_KEY` in `.env` (`ACCESS_AUD` stays `local-dev`) and start the server. It runs at `http://localhost:8787/mcp`:

```bash
pnpm dev
```

To try it by hand you have two options:

- **MCP Inspector:** start it and connect to `http://localhost:8787/mcp`. It takes you to the consent page.

  ```bash
  pnpm dlx @modelcontextprotocol/inspector
  ```

- **Claude Code**, on the same machine:

  ```bash
  claude mcp add --transport http garmin-local http://localhost:8787/mcp
  ```

Locally, KV is simulated and stored in `.wrangler/state`, and Access is simulated by `access.dev` in `wrangler.jsonc`.

Scripts:

| Script | What it does |
|---|---|
| `pnpm dev` | Local server with hot reload |
| `pnpm check` | Typecheck and tests |
| `pnpm typecheck` | TypeScript for `src/` and `test/` |
| `pnpm test` | Vitest suite inside workerd |
| `pnpm run deploy` | Deploy to Cloudflare (plain `pnpm deploy` is a different pnpm command) |
| `pnpm cf-typegen` | Regenerate `worker-configuration.d.ts` after changing `wrangler.jsonc` |
| `pnpm evals` | Run the synthetic prompts against a running server |

## Tests, CI and evals

- **Tests (`test/`)** run inside the Workers runtime with `@cloudflare/vitest-plugin`, mocking Garmin's responses. They cover:
  - the Garmin client: key exchange, token cache, retry on 401 and errors;
  - the full OAuth flow, and that the consent page refuses requests without this Access application's identity;
  - range splitting and search filters;
  - compact views, aggregations and the kilogram conversion;
  - the FIT decoder: real FIT files generated with the SDK's encoder, including a half-marathon-length activity, pauses and interval sampling;
  - the Drive sync: OAuth URL/state, idempotent daily and activity uploads, GPS exclusion, weekly/monthly files, disabled sync and the Access guard, with Google Drive mocked.
- **CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `pnpm typecheck` and `pnpm test` on every push to `main` and every pull request. It does not deploy.
- **Evals:** `evals/prompts.json` holds 26 realistic questions: sleep, recovery, trends, training, totals, and cases with no data or out of scope. They are in Spanish on purpose, plus one in English, to test a non-English user. `evals/run.mjs` runs them through Claude Code in headless mode against a running server, with no tools other than this MCP. It records which tools the model chose, errors, sizes and the answer. It needs the Claude CLI signed in. Results contain your data and go to `evals/results/`, which is git-ignored.

  ```bash
  pnpm evals --base http://localhost:8787 --model sonnet
  ```

## Deployment

For a Japanese step-by-step guide covering costs, secret storage, rotation and client compatibility, see [`docs/quickstart.ja.md`](docs/quickstart.ja.md).

### What gets deployed

| | |
|---|---|
| Worker | `garmin-mcp`, in your Cloudflare account |
| MCP URL | `https://garmin-mcp.<your-subdomain>.workers.dev/mcp` (the `workers.dev` subdomain of your account) |
| Root (`/`) | JSON with the name, version and MCP URL, handy as a health check |
| KV | `garmin-mcp-oauth-kv` and `garmin-mcp-sync-kv`, created by the first deploy and reused by later ones |
| Cron | Hourly trigger (`0 * * * *`) for the optional Drive sync; it is a no-op until sync is enabled |
| Secrets | `GARMIN_API_KEY`, `ACCESS_AUD`, plus optional `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_DRIVE_FOLDER_ID` |
| Access | A self-hosted Access application on `/authorize`; add `/sync` and `/oauth/google` for Drive sync |
| Observability | Workers logs on (dashboard → Workers & Pages → garmin-mcp → Logs) |
| Preview URLs | Off: the production origin is the only OAuth issuer |
| How it's deployed | By hand from your machine with `pnpm run deploy`. CI only checks. |

### First deploy

1. Sign in to wrangler (if it hangs, see [Troubleshooting](#troubleshooting)):

   ```bash
   pnpm wrangler login
   ```

2. Create the [Cloudflare Access](#cloudflare-access) application for `/authorize` and put its AUD tag in `.env` as `ACCESS_AUD`, next to `GARMIN_API_KEY`. If you don't know your `workers.dev` subdomain yet, deploy first: until `ACCESS_AUD` matches, `/authorize` answers 403.
3. Deploy, uploading both secrets at the same time:

   ```bash
   pnpm wrangler deploy --secrets-file .env
   ```

4. Wrangler prints the Worker URL: add `/mcp` and [connect a client](#connecting-a-client).

### Deploying changes

Check and deploy. Secrets and KV are kept between deploys:

```bash
pnpm check && pnpm run deploy
```

## Connecting a client

- **Claude (web, desktop, mobile):** on [claude.ai](https://claude.ai), Settings → Connectors → Add custom connector, with the MCP URL. A connector added there is also available in the desktop and mobile apps.
- **Claude Code:**

  ```bash
  claude mcp add --transport http garmin https://garmin-mcp.<your-subdomain>.workers.dev/mcp
  ```

  Then authenticate it from `/mcp`.
- **Other clients (Cursor, VS Code…):** any MCP client with OAuth and Streamable HTTP transport. Add it with the same URL.
- **ChatGPT:** custom MCP servers are currently available to Business and Enterprise/Edu workspaces on the web; the ChatGPT mobile apps cannot connect them, and Pro is limited to read/fetch servers. For mobile ChatGPT, use the optional Google Drive sync instead: it has been verified on a phone reading the `Garmin` folder. See [`docs/chatgpt-connector.md`](docs/chatgpt-connector.md) for the plan matrix and setup.

The client opens `/authorize` in your browser: sign in with the code Access emails you, check the application name and destination on the consent page, and click *Allow*. This flow has been tested end to end with Claude on the web.

## Google Drive sync (optional)

The Worker can copy Garmin data into a private Google Drive folder on an hourly Cron Trigger, so ChatGPT's Google Drive app (or any other tool) can read it without a custom MCP connection. This is off by default.

- **Permission:** the `drive.file` scope only. The Worker can see and write files it created itself; it cannot read the rest of your Drive. It creates a private `Garmin` folder in My Drive on the first run.
- **Files:** `latest-summary.md`, `daily/YYYY-MM-DD.md`, `activities/YYYY-MM-DD_<id>.md`, `activities/details/<id>.json`, `activities/splits/<id>.csv`, `weekly/YYYY-Www.md`, `monthly/YYYY-MM.md`.
- **Privacy:** GPS coordinates and location names are excluded unless `SYNC_INCLUDE_GPS=true`; the FIT record timeline is excluded unless `SYNC_INCLUDE_TIMELINE=true`.
- **Idempotent:** file names are deterministic, so a re-run updates the same files instead of duplicating them. A 90-day backfill starts at today and walks backwards, so recent data is available after the first run; the rest is spread over several hourly runs. Activities are processed today → recent → older backfill, with one fairness turn for the oldest pending backfill every `SYNC_BACKFILL_EVERY` runs; `latest-summary.md` marks missing FIT detail files as `pending`.
- **Owner-only:** `/sync`, `/sync/setup` and `/oauth/google/*` fail closed with 403 unless Cloudflare Access authenticates you for this application.

Setup (Google Cloud project, OAuth client, secrets, Access hostnames, enabling and revoking) is documented in [`docs/google-drive-sync.ja.md`](docs/google-drive-sync.ja.md). Once deployed, open `/sync/setup`, connect Google Drive, enable sync and run the first sync.

If the Google OAuth consent screen stays in **Testing**, Google expires the refresh token after 7 days. Publish the app once in **Google Auth Platform → Audience → Publish app** to stop the 7-day expiry. The Worker publishes `/home` and `/privacy` for the required branding URLs; reconnect once after publishing so the long-lived refresh token is issued. `drive.file` is non-sensitive, so publishing normally does not require Google verification.

The sync is designed for Workers Paid during the initial backfill: Workers Free has a 10 ms CPU limit and 50 subrequests per invocation, and FIT decoding can exceed both. A real Free-plan run with 7 days / 3 activities failed with `Too many subrequests by single Worker invocation`, so the shipped defaults are 3 days / 1 activity per run. Raise them after moving to Workers Paid.

## Operations

- **The Garmin key expires:** Garmin emails you a week before. Create a new key (deleting the old one) and update the secret. The cached Garmin token stops being used on its own, because the cache is tied to the key.

  ```bash
  pnpm wrangler secret put GARMIN_API_KEY
  ```

- **Change who can approve clients:** edit the policy of the Access application (Zero Trust → Access → Applications). Clients already connected keep working until their tokens expire.

- **Live logs:**

  ```bash
  pnpm wrangler tail garmin-mcp
  ```

- **Disconnect every client:** clear the `garmin-mcp-oauth-kv` namespace from the dashboard. Clients will have to authorize again.

## Security

- **Access to `/mcp`:** only with an OAuth token issued by this server for its own URL, with the `garmin:read` scope.
- **Consent page:**
  - It shows the application's name, whether it is verified and the host the token will be sent to, and warns when the destination is a local app.
  - The form carries a single-use handle bound to the browser and cannot be embedded in another site.
  - Only you reach it: Cloudflare Access signs you in with a one-time code to your email, and the Worker fails closed (403) unless the request carries this Access application's identity (`ctx.access`), so it can't be bypassed through another route.
- **Secrets:** the Garmin key only lives in the Worker's secrets. MCP clients never see it, and it never appears in logs or responses.
- **Drive sync:** the Google refresh token lives only in `SYNC_KV` (encrypted at rest by Cloudflare) and is never sent to a browser or an MCP client. The OAuth scope is `drive.file`, so the Worker cannot read the rest of your Drive; it creates and updates only its own `Garmin` folder. Disconnecting revokes the token at Google and deletes it from KV.
- **Read-only:** the Personal API cannot write, and the server only sends `GET` requests.
- **Personal use:** the Personal API is for the key's owner. This server is meant for a single user and should not be shared with others.

## Limits

- **What the Personal API doesn't offer:** Training Readiness, race predictions, devices, gear, courses, or uploading workouts. It is read-only and on demand, with no webhooks. The Swagger `maxmet` endpoint (VO2 max-related) does work with a Personal API key, but this server has no tool for it yet (see [the API guide](docs/garmin-personal-api.md)).
- **Rate limits:** Garmin publishes none. The server makes the requests for a range one after another, and `groupBy` scans at most 1,000 activities (10 requests).
- **CPU:** decoding a long FIT file takes more than the 10 ms of CPU per request of the Workers Free plan. The heaviest FIT file tested in production used 157 ms and worked. The optional Drive sync also decodes FIT files and does more subrequests; its defaults are sized for Workers Paid during the initial backfill.
- **Cost:** a single user's MCP traffic, KV and Workers usage fits comfortably in Cloudflare's free tier. A 90-day Drive backfill is likely to need Workers Paid ($5/month) for CPU and subrequest headroom.

## Troubleshooting

- **`wrangler login` waits and times out:** use the device code flow. It doesn't need the browser to call back to `localhost`, and here it only asks for the permissions this project needs:

  ```bash
  pnpm wrangler login --device --scopes account:read user:read workers:write workers_kv:write workers_scripts:write workers_tail:read
  ```

- **`/authorize` answers 403 "Access required":** the request didn't come through the Access application, or `ACCESS_AUD` doesn't match its AUD tag. Check the application's domain and path and the secret.
- **Tools answer "Garmin rejected the Personal API key":** the key expired or was deleted. Create another and update `GARMIN_API_KEY`.
- **A client can't connect or asks to authorize again:** its refresh token expired (over a month without use) or the KV was cleared. Authorize it again from the client.
- **Two `wrangler dev` at once fail with `SQLITE_BUSY`:** they share `.wrangler/state`. Start the second one with its own state:

  ```bash
  pnpm dev --port 8788 --persist-to /tmp/garmin-mcp-state
  ```

## License

[MIT](LICENSE) © Iván Barcia
