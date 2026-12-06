/**
 * The Drive sync engine. It reuses the Garmin client and FIT decoder, writes
 * idempotent files through the Drive client, and keeps a cursor so a 90-day
 * backfill is spread over several scheduled runs.
 */
import { GarminClient } from "../garmin/client";
import { addDays, today } from "../garmin/dates";
import { decodeFit, unzipActivity } from "../garmin/fit";
import { activityTotals } from "../mcp/summaries";
import { DriveClient, DriveError } from "./drive";
import {
  activityDate,
  isoWeek,
  isoWeekStart,
  renderActivity,
  renderActivityDetails,
  renderDaily,
  renderLatestSummary,
  renderPeriod,
  renderReadme,
  renderSplitsCsv,
  type ActivityData,
  type DailyData,
  type DetailStatus,
  type SyncContext,
} from "./format";
import { GoogleAuthError, googleConfigured, loadTokens } from "./google";
import { readCurrentHrZones } from "./hr-settings";
import { acquireLock, loadState, releaseLock, saveState, type SyncState } from "./state";

type Row = Record<string, unknown>;

export interface SyncResult {
  status: "ok" | "partial" | "skipped" | "error";
  reason?: string;
  days?: number;
  activities?: number;
  files?: number;
  errors?: string[];
}

export interface RunOptions {
  trigger: "cron" | "manual" | "test";
}

const MAX_ACTIVITY_IDS = 1_000;

export interface ActivityOrderOptions {
  /** Today's date in the configured time zone (YYYY-MM-DD). */
  today: string;
  /** Days, including today, treated as the recent window. */
  recentDays: number;
  /** Give the oldest unsynced backfill one turn before recent work. */
  preferBackfill?: boolean;
  /** A failed activity to try after other candidates at the same priority. */
  deferId?: string;
}

/**
 * Newest first, with a bounded fairness turn for old backfill.
 *
 * Order: today, the recent window (newest first), older backfill (oldest
 * first), then recently synced activities. `preferBackfill` moves the oldest
 * unsynced backfill to the front for one run, so a stream of new activities
 * cannot starve history. `deferId` puts a repeatedly failing activity after
 * its peers without ever dropping it.
 */
export function orderedCandidates(
  activities: Row[],
  syncedIds: string[],
  options: ActivityOrderOptions,
): Row[] {
  const synced = new Set(syncedIds);
  const today = options.today;
  const recentDays = Math.max(1, Math.floor(options.recentDays));
  const recentCutoff = addDays(today, -(recentDays - 1));
  const defer = options.deferId;
  const unsynced = activities.filter((activity) => {
    const id = activityId(activity);
    return Boolean(id && !synced.has(id));
  });
  const sortNewestFirst = (items: Row[]) =>
    items.sort((left, right) => {
      const deferred = Number(activityId(left) === defer) - Number(activityId(right) === defer);
      return deferred || activityDate(right).localeCompare(activityDate(left));
    });
  const sortOldestFirst = (items: Row[]) =>
    items.sort((left, right) => {
      const deferred = Number(activityId(left) === defer) - Number(activityId(right) === defer);
      return deferred || activityDate(left).localeCompare(activityDate(right));
    });

  const todayItems = sortNewestFirst(unsynced.filter((activity) => activityDate(activity) === today));
  const recentItems = sortNewestFirst(
    unsynced.filter((activity) => activityDate(activity) >= recentCutoff && activityDate(activity) < today),
  );
  const backfillItems = sortOldestFirst(unsynced.filter((activity) => activityDate(activity) < recentCutoff));
  const recentlySynced = sortNewestFirst(
    activities.filter((activity) => {
      const id = activityId(activity);
      return Boolean(id && synced.has(id) && activityDate(activity) >= recentCutoff);
    }),
  );

  if (options.preferBackfill && backfillItems.length > 0) {
    return [...backfillItems, ...todayItems, ...recentItems, ...recentlySynced];
  }
  return [...todayItems, ...recentItems, ...backfillItems, ...recentlySynced];
}

export async function runSync(env: Env, options: RunOptions): Promise<SyncResult> {
  const state = await loadState(env);
  if (!state.enabled) return { status: "skipped", reason: "sync is disabled" };
  if (state.authRequired) {
    return { status: "skipped", reason: "Google Drive reconnect required. Open /sync/setup and connect again." };
  }
  if (!googleConfigured(env) || !(await loadTokens(env))) {
    return { status: "error", reason: "Google Drive is not configured or connected. Open /sync/setup." };
  }
  if (!(await acquireLock(env))) return { status: "skipped", reason: "another sync is running" };

  const ctx: SyncContext = {
    timeZone: env.TIMEZONE || "UTC",
    syncedAt: new Date().toISOString(),
    includeGps: String(env.SYNC_INCLUDE_GPS) === "true",
    includeTimeline: String(env.SYNC_INCLUDE_TIMELINE) === "true",
  };
  const errors: string[] = [];
  let days = 0;
  let activities = 0;
  let files = 0;

  state.lastAttemptAt = ctx.syncedAt;
  state.lastTrigger = options.trigger;
  await saveState(env, state);

  try {
    const garmin = new GarminClient({
      apiKey: env.GARMIN_API_KEY,
      region: env.GARMIN_REGION,
      kv: env.OAUTH_KV,
    });
    const drive = new DriveClient(env);
    const todayDate = today(ctx.timeZone);
    // One extra request per run; a failure here must not fail the sync.
    ctx.currentHrZones = await readCurrentHrZones(garmin);
    const backfillDays = integer(env.SYNC_BACKFILL_DAYS, 90);
    const maxDays = integer(env.SYNC_MAX_DAYS_PER_RUN, 3);
    const maxActivities = integer(env.SYNC_MAX_ACTIVITIES_PER_RUN, 1);
    const summaryDays = integer(env.SYNC_SUMMARY_DAYS, 90);

    const dailyData: DailyData[] = [];
    // Backfill starts at today and walks backwards, so the newest data is
    // available after the first run. Incremental runs then cover the last days.
    const backfillStart = addDays(todayDate, -(backfillDays - 1));
    let cursor = state.backfillDone ? addDays(todayDate, -2) : (state.dailyCursor ?? todayDate);
    const step = state.backfillDone ? 1 : -1;
    const inRange = (date: string) => (step === 1 ? date <= todayDate : date >= backfillStart);
    while (inRange(cursor) && days < maxDays) {
      try {
        const data = await fetchDaily(garmin, cursor);
        dailyData.push(data);
        await drive.upload(`daily/${cursor}.md`, renderDaily(data, ctx), "text/markdown");
        days++;
        files++;
        cursor = addDays(cursor, step);
        state.dailyCursor = cursor;
      } catch (error) {
        // Keep the cursor on the failed day so the next run retries it.
        errors.push(`daily ${cursor}: ${message(error)}`);
        break;
      }
    }
    // One checkpoint per batch, not per day: a crash can re-fetch at most the
    // days already uploaded in this run (the files are idempotent), while the
    // cursor still advances so a later run resumes from the last saved batch.
    let dailyCheckpoint = days > 0;
    if (!state.backfillDone && !inRange(cursor)) {
      state.backfillDone = true;
      dailyCheckpoint = true;
    }
    if (dailyCheckpoint) await saveState(env, state);

    // The backfill walks into the past, so the newest days are not in this
    // run's window after the first run. Refresh them every time so
    // latest-summary.md and today's daily file stay current.
    for (const date of [todayDate, addDays(todayDate, -1), addDays(todayDate, -2)]) {
      if (dailyData.some((day) => day.date === date)) continue;
      try {
        const data = await fetchDaily(garmin, date);
        dailyData.push(data);
        await drive.upload(`daily/${date}.md`, renderDaily(data, ctx), "text/markdown");
        files++;
      } catch (error) {
        errors.push(`recent daily ${date}: ${message(error)}`);
      }
    }
    dailyData.sort((left, right) => left.date.localeCompare(right.date));

    const activityStart = addDays(todayDate, -(summaryDays - 1));
    const allActivities = await fetchActivities(garmin, activityStart, todayDate);
    const totals = {
      week: activityTotals(allActivities.map(totalsRow), "week"),
      month: activityTotals(allActivities.map(totalsRow), "month"),
    };
    const recentDays = Math.max(1, integer(env.SYNC_RECENT_DAYS, 7));
    const backfillEvery = Math.max(1, integer(env.SYNC_BACKFILL_EVERY, 4));
    const recentCutoff = addDays(todayDate, -(recentDays - 1));
    const syncedSet = new Set(state.syncedActivityIds);
    const withId = allActivities.filter((activity) => Boolean(activityId(activity)));
    const recentActivityRows = withId.filter((activity) => activityDate(activity) >= addDays(todayDate, -6));
    const pendingRecent = recentActivityRows.filter((activity) => !syncedSet.has(activityId(activity)!)).length;
    const pending = withId.filter((activity) => !syncedSet.has(activityId(activity)!)).length;
    const todayActivities = withId.filter((activity) => activityDate(activity) === todayDate);
    const todayDetail: DetailStatus["today"] =
      todayActivities.length === 0
        ? "none"
        : todayActivities.every((activity) => syncedSet.has(activityId(activity)!))
          ? "complete"
          : "pending";
    const detailStatus: DetailStatus = {
      syncedIds: syncedSet,
      pending,
      total: withId.length,
      pendingRecent,
      totalRecent: recentActivityRows.length,
      today: todayDetail,
      backfillEvery,
    };
    const unsyncedBackfill = withId.some(
      (activity) => !syncedSet.has(activityId(activity)!) && activityDate(activity) < recentCutoff,
    );
    const attempts = state.activityRunsSinceBackfill ?? 0;
    const preferBackfill = unsyncedBackfill && attempts >= backfillEvery - 1;
    const candidates = orderedCandidates(allActivities, state.syncedActivityIds, {
      today: todayDate,
      recentDays,
      preferBackfill,
      deferId: state.lastIncompleteActivityId,
    });

    const weeks = new Set<string>([isoWeek(isoWeekStart(todayDate))]);
    const months = new Set<string>([todayDate.slice(0, 7)]);
    for (const activity of candidates.slice(0, maxActivities)) {
      const id = activityId(activity);
      if (!id) continue;
      const isBackfill = activityDate(activity) < recentCutoff;
      let complete = false;
      try {
        complete = await syncActivity(garmin, drive, activity, ctx, errors);
        activities++;
        files += 3;
        weeks.add(isoWeek(isoWeekStart(activityDate(activity))));
        months.add(activityDate(activity).slice(0, 7));
      } catch (error) {
        if (isAuthError(error)) throw error;
        errors.push(`activity ${id}: ${message(error)}`);
      }
      if (isBackfill) {
        state.activityRunsSinceBackfill = 0;
      } else {
        state.activityRunsSinceBackfill = unsyncedBackfill ? (state.activityRunsSinceBackfill ?? 0) + 1 : 0;
      }
      if (complete) {
        state.syncedActivityIds = [id, ...state.syncedActivityIds.filter((value) => value !== id)].slice(0, MAX_ACTIVITY_IDS);
        if (state.lastIncompleteActivityId === id) state.lastIncompleteActivityId = undefined;
      } else {
        state.lastIncompleteActivityId = id;
      }
    }
    if (activities > 0) await saveState(env, state);

    const updatedSynced = new Set(state.syncedActivityIds);
    detailStatus.syncedIds = updatedSynced;
    detailStatus.pending = withId.filter((activity) => !updatedSynced.has(activityId(activity)!)).length;
    detailStatus.pendingRecent = recentActivityRows.filter(
      (activity) => !updatedSynced.has(activityId(activity)!),
    ).length;
    detailStatus.today =
      todayActivities.length === 0
        ? "none"
        : todayActivities.every((activity) => updatedSynced.has(activityId(activity)!))
          ? "complete"
          : "pending";

    for (const week of weeks) {
      const rows = totals.week.filter((row) => isoWeek(String(row.weekStarting ?? "")) === week);
      await drive.upload(
        `weekly/${week}.md`,
        renderPeriod("week", week, totals.week, allActivities, ctx),
        "text/markdown",
      );
      files++;
      if (rows.length === 0) continue;
    }
    for (const month of months) {
      const rows = totals.month.filter((row) => row.month === month);
      await drive.upload(`monthly/${month}.md`, renderPeriod("month", month, totals.month, allActivities, ctx), "text/markdown");
      files++;
      if (rows.length === 0) continue;
    }

    const recent = allActivities.filter((activity) => activityDate(activity) >= addDays(todayDate, -6));
    if (dailyData.some((day) => day.date === todayDate)) {
      const recentDays = dailyData
        .filter((day) => day.date >= addDays(todayDate, -6))
        .sort((left, right) => left.date.localeCompare(right.date));
      await drive.upload("latest-summary.md", renderLatestSummary(recentDays, recent, ctx, detailStatus), "text/markdown");
      files++;
    }
    await drive.upload("README.md", renderReadme(ctx), "text/markdown");
    files++;

    const partial = errors.length > 0;
    if (partial) state.lastPartialAt = ctx.syncedAt;
    else state.lastSuccessAt = ctx.syncedAt;
    state.authRequired = false;
    state.lastAuthErrorAt = undefined;
    state.lastError = partial ? `${errors.length} item(s) failed: ${errors[0]}` : undefined;
    state.counts = { days, activities, files };
    await saveState(env, state);
    return {
      status: partial ? "partial" : "ok",
      days,
      activities,
      files,
      ...(partial && { errors: errors.slice(0, 10) }),
    };
  } catch (error) {
    if (isAuthError(error)) {
      state.authRequired = true;
      state.lastAuthErrorAt = ctx.syncedAt;
    }
    state.lastError = message(error);
    await saveState(env, state);
    return { status: "error", reason: state.lastError };
  } finally {
    await releaseLock(env);
  }
}

function isAuthError(error: unknown): boolean {
  if (error instanceof GoogleAuthError) return error.status === 400 || error.status === 401;
  if (error instanceof DriveError) return error.status === 401;
  return false;
}

async function fetchDaily(garmin: GarminClient, date: string): Promise<DailyData> {
  const summary = await safeGet(garmin, "/usersummary-service/usersummary/daily", { calendarDate: date });
  const sleep = await safeGet(garmin, "/sleep-service/sleep/dailySleep", { date });
  const hrv = await safeGet(garmin, `/hrv-service/hrv/${date}`);
  return { date, summary, sleep, hrv };
}

async function fetchActivities(garmin: GarminClient, start: string, end: string): Promise<Row[]> {
  const all: Row[] = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const page =
      (await garminRetry(() =>
        garmin.getJson<Row[]>("/activitylist-service/activities/search/activities", {
          start: offset,
          limit: 100,
          startDate: start,
          endDate: end,
        }),
      )) ?? [];
    all.push(...page);
    if (page.length < 100) break;
  }
  return all;
}

async function syncActivity(
  garmin: GarminClient,
  drive: DriveClient,
  activity: Row,
  ctx: SyncContext,
  errors: string[],
): Promise<boolean> {
  const id = activityId(activity);
  if (!id) return true;
  const detail = await safeGet(garmin, `/activity-service/activity/${id}`);
  let fit = null;
  let fitComplete = true;
  try {
    const bytes = await garminRetry(() => garmin.getBytes(`/download-service/files/activity/${id}`));
    const file = unzipActivity(bytes).find(({ name }) => /\.fit$/i.test(name));
    if (file) {
      fit = decodeFit(file.name, file.data, {
        includeRecords: ctx.includeTimeline,
        maxRecords: 500,
        splitDistance: 1000,
        ...(ctx.includeTimeline && { sampleSeconds: 60 }),
      });
    }
  } catch (error) {
    if (statusOf(error) !== 404) {
      errors.push(`activity ${id} FIT: ${message(error)}`);
      // Do not mark the activity as synced: the next run retries it, and the
      // activity files are idempotent.
      fitComplete = false;
    }
  }
  const data: ActivityData = { activity, detail, fit };
  const date = activityDate(activity);
  await drive.upload(`activities/${date}_${id}.md`, renderActivity(data, ctx), "text/markdown");
  await drive.upload(`activities/details/${id}.json`, renderActivityDetails(data, ctx), "application/json");
  await drive.upload(`activities/splits/${id}.csv`, renderSplitsCsv(fit), "text/csv");
  return fitComplete;
}

async function safeGet(garmin: GarminClient, path: string, query?: Record<string, string>): Promise<Row | null> {
  try {
    return await garminRetry(() => garmin.getJson<Row>(path, query));
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** Back off on Garmin 429/5xx responses; other errors (404, invalid key) fail fast. */
async function garminRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const status = statusOf(error);
      if (attempt >= 2 || (status !== 429 && (status ?? 0) < 500)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error ? Number((error as { status: unknown }).status) : undefined;
}

function activityId(activity: Row): string | undefined {
  const value = activity.activityId;
  return typeof value === "number" || (typeof value === "string" && value) ? String(value) : undefined;
}

function totalsRow(activity: Row): Row {
  const type = activity.activityType;
  const typeKey = type && typeof type === "object" ? (type as Row).typeKey : type;
  return {
    activityType: typeKey ? String(typeKey) : "other",
    startTimeLocal: activity.startTimeLocal,
    distance: activity.distance,
    duration: activity.duration,
    movingDuration: activity.movingDuration,
    elevationGain: activity.elevationGain,
    averageHR: activity.averageHR,
    calories: activity.calories,
    activityTrainingLoad: activity.activityTrainingLoad,
  };
}

function integer(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type { SyncState };
