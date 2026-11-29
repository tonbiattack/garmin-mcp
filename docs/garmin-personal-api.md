# Garmin Personal API: onboarding, restrictions and data availability

This document records what is known about the Garmin Connect Personal API for people who want to self-host this server. Every claim is labelled by source, because some behaviour is documented by Garmin and some is only known from this project's implementation or from the upstream author's production use.

Legend:

- **Official:** stated in Garmin's documentation or in the Personal API Swagger reference.
- **Code:** implemented and covered by this repository's tests, with Garmin mocked.
- **Upstream empirical:** observed by the upstream author in production and described in the README.
- **Unverified:** not yet confirmed with a real Personal API key in this fork.

## 1. Eligibility and key issuance

**Official** ([Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api), [FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq)):

1. Sign in to Garmin Connect on the web.
2. Open **Settings → Personal API** ([Personal API Key page](https://connect.garmin.com/app/settings/personalApiToken)).
3. Select **Create Key**, read and accept the terms, and choose an expiration period.
4. Copy the key immediately. It is shown once and cannot be viewed again.

The following points are also official:

- The key can be set to expire after 30, 90, 180 days, or one year. Garmin emails a reminder about a week before expiry.
- Only one key is active per account. Creating another requires deleting the current one.
- Deleting the key also invalidates the access tokens generated from it.
- Access tokens last 24 hours or until the key expires, whichever comes first. There are no refresh tokens: a new token is obtained by exchanging the key again.
- The Personal API is for an individual's own data. It is **not intended for commercial applications serving multiple end users**.

The key is a password-equivalent secret. It must not be committed, pasted into issues, or shared between users.

## 2. Authentication

**Official** (FAQ):

```bash
curl -X POST 'https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token' \
  -H 'Authorization: ApiKey <your-api-key>'
```

The response is an access token. The server caches it in memory and KV, keyed by a hash of the API key, so rotating the key invalidates the cache.

**Code:** a 401 from an API call triggers one forced token exchange and one retry. If the second attempt also fails, the tool returns an actionable error.

The global host is `personal.connectapi.garmin.com` and the China host is `personal.connectapi.garmin.cn`; `GARMIN_REGION` selects one.

## 3. Personal use, published code and multi-user hosting

This is a summary of Garmin's stated position, not legal advice.

**Official:** the FAQ says the Personal API is for personal use and is "not intended for commercial applications serving multiple end users". It is separate from the Garmin Connect Developer Program, which is the route for organisations building integrations for many users ([program overview](https://developer.garmin.com/gc-developer-program/overview/)).

What this project does:

- The code is MIT-licensed. Publishing the client code does not publish anyone's Garmin data or key.
- Each user deploys their own Worker in their own Cloudflare account and uses their own Personal API key. The server also has exactly one OAuth user: the person who controls `/authorize`.
- The fork must not be deployed as a shared service that holds one key and serves other people's requests. That would change the nature of the integration and is outside what Garmin describes.

The terms shown when creating the key, not this document, govern use. Read them before deploying. The general [Garmin Terms of Use](https://www.garmin.com/en-US/legal/terms-of-use/) and the [Garmin Connect Developer Program Agreement](https://developerportal.garmin.com/sites/default/files/Garmin%20Connect%20Developer%20Program%20Agreement.pdf) are useful references, but the latter is the business-program agreement.

## 4. What the API exposes

**Official:** the [Personal API Swagger reference](https://developer.garmin.com/gc-developer-program/personal/swagger-docs/) lists the endpoints and schemas. The server exposes one tool per endpoint for 26 of them.

| Area | Endpoints used by this server | Status |
|---|---|---|
| Activities | `activitylist-service/activities/search/activities`, `activity-service/activity/{id}`, `.../workouts` | Code: search filters and compact totals tested. Real key: search and detail returned data |
| Activity file | `download-service/files/activity/{id}` | Code: FIT ZIP/bare FIT decoding, sessions, laps, per-km splits, zones and sampled timeline tested with synthetic FIT. Real key: a 161,895-byte ZIP decoded to 5,420 records, 1 session, 14 laps, 14 splits and 48 zone rows |
| Daily wellness | `usersummary-service/usersummary/daily`, `v2/dailysummaries`, `stats/steps`, `stats/stress`, `stats/hydration` | Code: range splitting and compact views tested. Real key: daily summary and a 7-day steps range returned data |
| Heart rate and SpO2 | `wellness-service/wellness/dailyHeartRate`, `wellness/daily/spo2acclimation` | Code: daily heart rate and sample filtering tested; SpO2 not requested in the real-key check |
| Body Battery | `wellness-service/wellness/bodyBattery/reports/daily` | Code: hourly chunks tested. Real key: 7 daily reports returned |
| Sleep | `sleep-service/sleep/dailySleep`, `dailySleepSummariesByDate` | Code: summarisation and range windows tested. Real key: returned stages, score and sleep-need fields |
| HRV | `hrv-service/hrv/{date}`, `hrv-service/hrv/daily/{from}/{to}` | Code: range splitting tested. Real key: day and 7-day range returned summaries |
| Weight and body composition | `weight-service/weight/range`, `weight/all`, `goal-service/goal/user/effective/weightgoal` | Code: gram-to-kilogram conversion tested. Real key: a 30-day range returned data |
| Fitness and zones | `fitnessage-service/fitnessage/v2`, `biometric-service/heartRateZones/v2` | Code; not requested in the real-key check |
| Nutrition, menstrual cycle, profile | `nutrition-service/food/logs`, `periodichealth-service/menstrualcycle/*`, `userprofile-service/userprofile/settings` | Code; not requested in the real-key check |

**Official but not exposed by this server:** the Swagger reference also lists `activity-service/activity/activityTypes/simple` (metadata) and `metrics-service/metrics/maxmet/daily` (max-metabolic / VO2 max-related schemas). There is no tool for either. The upstream README said VO2 max was not offered; **verified with a real Personal API key on 2026-11-29: `maxmet` returned 200 with 4 entries for a 7-day range**, so the endpoint works and the README claim was wrong. A `garmin_get_vo2max`-style tool is a candidate, not implemented yet.

**Not in the Personal API** (official Swagger has no endpoint, and the README lists the same gaps): Training Readiness, race predictions, devices, gear, courses, workout upload, and webhooks. The API is read-only and on demand.

**Upstream empirical:** Garmin sends weight and body composition in grams even though its reference says kilograms. This server converts to kilograms.

## 5. Range limits, rate limits and errors

**Official:** the Personal API reference does not publish per-endpoint maximum ranges or rate limits.

**Code and upstream empirical:** the server splits requests into windows that Garmin accepts in practice:

| Endpoint group | Window per request |
|---|---|
| Daily summaries (`v2/dailysummaries`) | 365 days |
| Steps and stress | 28 days |
| Sleep summaries, HRV history, Body Battery, hydration, wellness activities | 31 days |
| Overall range accepted by the tools | 366 days |

All other ranges are split automatically, sequentially, and merged. `groupBy` on activity search pages through at most 1,000 activities (10 requests of 100).

**Code:** Garmin errors become tool errors that say what to do:

| Status | Meaning in this server |
|---|---|
| 400 | Invalid parameters or range |
| 401 | Key or token rejected (after one retry) |
| 403 | Account not allowed for the resource |
| 404 | No such activity or address |
| 429 | Rate limited: wait and retry, or request less |
| 5xx / timeout | Garmin-side failure or no answer within 20 seconds |

**Unverified:** whether Garmin enforces hidden quotas per key or per day. The server makes requests sequentially to avoid bursts.

## 6. Data retention and history

**Official:** the FAQ does not describe a retention period for the data returned by the Personal API.

**Unverified:** how far back each endpoint returns data for a given account, and whether deleted Garmin Connect records disappear from the API. In practice the server merges whatever Garmin returns; empty ranges produce no data rather than an error.

Do not assume the API exposes every metric visible in the Garmin Connect app or on the watch. Garmin Connect-only features (for example Training Readiness) have no endpoint in the Swagger reference.

## 7. Sanitising development data

This repository does not contain real Garmin data:

- FIT tests generate their activity with Garmin's official SDK encoder (`test/fit-activity.ts`). The location is a fixed synthetic point, and the records are synthetic.
- API tests mock Garmin responses with made-up values.
- `evals/results/` is git-ignored because eval runs contain real answers.
- Do not commit `.env`, exported FIT/GPX files, screenshots of health data, or activity IDs tied to a person's account.

If you add fixtures from a real account, strip GPS tracks, timestamps, activity IDs, device serial numbers and any free-text location names first, and confirm that the fixture cannot be re-identified.

## 8. Reproducible onboarding checklist

1. Create a Garmin Connect account and enable the web profile (if you have not already).
2. Create a Personal API key with the shortest expiry that fits your maintenance habits. Save it in a password manager.
3. Put it in `.env` as `GARMIN_API_KEY`. Never commit `.env`.
4. Follow [the Japanese self-hosting guide](quickstart.ja.md) or the README's Deployment section to deploy the Worker with `--secrets-file`.
5. Connect one MCP client and run a read-only call (`garmin_get_profile_settings` or `garmin_get_daily_summary`).
6. Call `garmin_search_activities`, then `garmin_get_activity_fit` on one activity, to confirm activity history and FIT download for your account.
7. Call `garmin_get_sleep`, `garmin_get_hrv` and `garmin_get_weight` to confirm the other data families.
8. Record which endpoints return data and which return 404/403 on your account. Endpoint availability can differ by account, device and region.
9. Delete the key and create a new one once to confirm the rotation procedure before you depend on it.

## 9. Real-key check (2026-11-29)

One real Personal API key was used from this development environment. Only status codes, counts and field names were recorded; no personal values were printed.

| Check | Result |
|---|---|
| Token exchange | 200 |
| Activity search (limit 5) | 200, 5 activities |
| Activity detail | 200 |
| FIT download | 200, `application/x-zip-compressed`, 161,895 bytes |
| FIT decode | 5,420 records, 1 session, 14 laps, 14 distance splits, 48 time-in-zone rows; timeline columns include cadence, power, altitude and temperature; splits include average cadence and power |
| Daily summary | 200 |
| Sleep | 200, stages, score and sleep-need fields present |
| HRV (day) | 200, `hrvSummary` and `hrvReadings` present |
| HRV (7-day range) | 200 |
| Weight (30-day range) | 200 |
| Steps (7-day range) | 200, 7 days |
| Body Battery (7-day range) | 200, 7 reports |
| maxmet / VO2 max (7-day range) | 200, 4 entries |
| Rate limiting | No 429 with a handful of sequential requests; limits still unknown |
| History depth | Not tested beyond 30 days |

This confirms activity history, FIT download, laps, per-km splits and the sleep, HRV, weight, steps and Body Battery endpoints for this account. It does not prove that every account or device has the same data, and the exact per-request maximum ranges remain empirical.

## 10. Verification status

| Claim | Source | Verified in this fork |
|---|---|---|
| Key creation, expiry and 24-hour tokens | Official FAQ | Real key: token exchange 200 |
| Personal-use restriction | Official FAQ | Documentation only; not legal advice |
| Endpoint list | Official Swagger | 28 GET endpoints listed |
| Endpoint response shapes | Project code and tests | Real key: activity, sleep, HRV, weight, steps and Body Battery returned 200 |
| FIT sessions, laps, splits, zones, timeline | Project code and tests | Real key: a 5,420-record activity decoded |
| Range windows | Code plus upstream README | Real 7- and 30-day requests worked; exact maximum still unverified |
| Rate-limit behaviour | Upstream README | No 429 observed; not tested under load |
| VO2 max availability | Swagger `maxmet` | Real key: 200, 4 entries |
| History depth | Not documented | Unverified |

Remaining unknowns (exact maximum ranges, rate limits under load, history depth, and the legal reading of the terms) are recorded above rather than guessed.
