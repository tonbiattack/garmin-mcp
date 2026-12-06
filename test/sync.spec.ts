import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src";
import type { DecodedFitFile } from "../src/garmin/fit";
import { runSync, orderedCandidates } from "../src/sync/engine";
import type { SyncState } from "../src/sync/state";
import {
  type ActivityData,
  type SyncContext,
  isoWeek,
  renderActivity,
  renderActivityDetails,
  renderLatestSummary,
  renderPeriod,
} from "../src/sync/format";
import { describeHrZoneConfig, hrZoneRange, readHrZones } from "../src/sync/zones";
import { consumeState, createGoogleAuthUrl } from "../src/sync/google";
import { fitActivity } from "./fit-activity";

const GARMIN = "https://personal.connectapi.garmin.com";
const BASE = "https://garmin-mcp.example.com";

function contextWithAccess(ctx: ExecutionContext): ExecutionContext {
  const access = { aud: env.ACCESS_AUD, getIdentity: async () => ({ email: "owner@example.com" }) };
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "access") return access;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type FakeFile = { name: string; parent: string; content: string };

class FakeDrive {
  folders = new Map<string, { name: string; parent: string }>();
  files = new Map<string, FakeFile>();
  #next = 1;

  paths(): string[] {
    return [...this.files.values()].map((file) => this.pathOf(file)).sort();
  }

  fileAt(path: string): FakeFile | undefined {
    return [...this.files.values()].find((file) => this.pathOf(file) === path);
  }

  pathOf(file: FakeFile): string {
    const parts: string[] = [];
    let parent = file.parent;
    while (parent !== "root") {
      const folder = this.folders.get(parent);
      if (!folder) break;
      parts.unshift(folder.name);
      parent = folder.parent;
    }
    parts.push(file.name);
    return parts.join("/");
  }

  async handle(url: URL, init: RequestInit | undefined): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";

    if (url.pathname === "/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const name = unquote(q.match(/name = '((?:\\'|[^'])*)'/)?.[1] ?? "");
      const parent = q.match(/'([^']+)' in parents/)?.[1] ?? "";
      if (q.includes("application/vnd.google-apps.folder")) {
        const found = [...this.folders.entries()].find(([, folder]) => folder.name === name && folder.parent === parent);
        return Response.json({ files: found ? [{ id: found[0], name }] : [] });
      }
      const found = [...this.files.entries()].find(([, file]) => file.name === name && file.parent === parent);
      return Response.json({ files: found ? [{ id: found[0], name }] : [] });
    }

    if (url.pathname === "/drive/v3/files" && method === "POST") {
      const metadata = JSON.parse(body) as { name: string; parents: string[] };
      const id = `folder-${this.#next++}`;
      this.folders.set(id, { name: metadata.name, parent: metadata.parents[0]! });
      return Response.json({ id });
    }

    if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
      const boundary = String((init?.headers as Record<string, string>)["content-type"]).split("boundary=")[1]!;
      const parts = body.split(`--${boundary}`);
      const metadataPart = parts[1] ?? "";
      const metadata = JSON.parse(metadataPart.slice(metadataPart.indexOf("\r\n\r\n") + 4).trim()) as {
        name: string;
        parents: string[];
      };
      const contentPart = parts[2] ?? "";
      const content = contentPart.slice(contentPart.indexOf("\r\n\r\n") + 4, contentPart.lastIndexOf("\r\n"));
      const id = `file-${this.#next++}`;
      this.files.set(id, { name: metadata.name, parent: metadata.parents[0]!, content });
      return Response.json({ id });
    }

    if (url.pathname.startsWith("/upload/drive/v3/files/") && method === "PATCH") {
      const id = url.pathname.split("/").at(-1)!;
      const file = this.files.get(id);
      if (!file) return new Response("not found", { status: 404 });
      file.content = body;
      return Response.json({ id });
    }

    return new Response("not mocked", { status: 500 });
  }
}

function unquote(value: string): string {
  return value.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
}

function installFetchMock(
  drive: FakeDrive,
  options: { googleTokenError?: boolean; fitError?: boolean } = {},
) {
  const realFetch = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === GARMIN) {
      if (url.pathname.endsWith("/personal-api-key/token")) return new Response("token");
      if (url.pathname === "/usersummary-service/usersummary/daily") {
        return Response.json({
          calendarDate: url.searchParams.get("calendarDate"),
          totalSteps: 1000,
          totalDistanceMeters: 8000,
          activeKilocalories: 400,
          totalKilocalories: 2000,
          floorsAscended: 5,
          restingHeartRate: 50,
          minHeartRate: 40,
          maxHeartRate: 150,
          averageStressLevel: 30,
          maxStressLevel: 70,
          bodyBatteryHighestValue: 80,
          bodyBatteryLowestValue: 20,
          bodyBatteryAtWakeTime: 70,
          averageSpo2: 97,
          lowestSpo2: 94,
          avgWakingRespirationValue: 14,
        });
      }
      if (url.pathname === "/sleep-service/sleep/dailySleep") {
        return Response.json({
          calendarDate: url.searchParams.get("date"),
          sleepTimeSeconds: 27000,
          deepSleepSeconds: 5400,
          lightSleepSeconds: 14400,
          remSleepSeconds: 5400,
          awakeSleepSeconds: 1800,
          awakeCount: 2,
          sleepScores: { overall: { value: 80, qualifierKey: "GOOD" } },
          sleepNeed: { actual: 480 },
          avgHeartRate: 52,
          avgSleepStress: 20,
          sleepStartTimestampLocal: "2026-11-28T23:30:00.0",
          sleepEndTimestampLocal: "2026-11-29T07:00:00.0",
        });
      }
      if (url.pathname.startsWith("/hrv-service/hrv/")) {
        return Response.json({
          hrvSummary: {
            lastNightAvg: 55,
            weeklyAvg: 54,
            lastNight5MinHigh: 70,
            baseline: { markerValue: 55 },
            status: "BALANCED",
            feedbackPhrase: "Within your baseline",
          },
        });
      }
      if (url.pathname === "/activitylist-service/activities/search/activities") {
        return Response.json([
          {
            activityId: 123,
            activityName: "Morning Run",
            activityType: { typeKey: "running" },
            startTimeLocal: "2026-11-29 07:30:00",
            distance: 10_000,
            duration: 3000,
            movingDuration: 3000,
            elevationGain: 50,
            averageHR: 150,
            calories: 700,
          },
        ]);
      }
      if (url.pathname === "/activity-service/activity/123") {
        return Response.json({
          activityId: 123,
          activityName: "Morning Run",
          locationName: "Tokyo",
          positionLat: 35.6,
          positionLong: 139.7,
          activityTypeDTO: { typeKey: "running" },
          summaryDTO: {
            activityId: 123,
            activityName: "Morning Run",
            startTimeLocal: "2026-11-29 07:30:00",
            distance: 10_000,
            duration: 3000,
            movingDuration: 3000,
            elevationGain: 50,
            elevationLoss: 40,
            averageSpeed: 3.33,
            averageHR: 150,
            maxHR: 175,
            averageRunCadence: 170,
            avgPower: 250,
            maxPower: 400,
            calories: 700,
            aerobicTrainingEffect: 3.2,
            anaerobicTrainingEffect: 0.2,
            activityTrainingLoad: 100,
          },
        });
      }
      if (url.pathname === "/download-service/files/activity/123") {
        if (options.fitError) return new Response("fit unavailable", { status: 500 });
        return new Response(zipSync({ "123_ACTIVITY.fit": fitActivity() }));
      }
      return new Response("not mocked", { status: 404 });
    }
    if (url.hostname === "oauth2.googleapis.com") {
      if (options.googleTokenError) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ access_token: "google-access", expires_in: 3600, token_type: "Bearer" });
    }
    if (url.hostname === "www.googleapis.com") return drive.handle(url, init);
    return realFetch(input, init);
  });
}

function syncEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(env as unknown as Record<string, unknown>),
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: "client-secret",
    SYNC_MAX_DAYS_PER_RUN: "3",
    SYNC_MAX_ACTIVITIES_PER_RUN: "1",
    ...overrides,
  } as unknown as Env;
}

/** Wrap the test KV so a run's writes can be attributed to a key. */
function countingKv(): { kv: KVNamespace; puts: Map<string, number>; deletes: Map<string, number> } {
  const puts = new Map<string, number>();
  const deletes = new Map<string, number>();
  const base = env.SYNC_KV;
  const bump = (map: Map<string, number>, key: unknown) => {
    const name = String(key);
    map.set(name, (map.get(name) ?? 0) + 1);
  };
  const kv = {
    get: (...args: unknown[]) => (base.get as (...a: unknown[]) => Promise<unknown>)(...args),
    put: (...args: unknown[]) => {
      bump(puts, args[0]);
      return (base.put as (...a: unknown[]) => Promise<void>)(...args);
    },
    delete: (...args: unknown[]) => {
      bump(deletes, args[0]);
      return (base.delete as (...a: unknown[]) => Promise<void>)(...args);
    },
    list: (...args: unknown[]) => (base.list as (...a: unknown[]) => Promise<unknown>)(...args),
  } as unknown as KVNamespace;
  return { kv, puts, deletes };
}

async function seedState(enabled = true): Promise<void> {
  await env.SYNC_KV.put(
    "sync:state",
    JSON.stringify({ enabled, backfillDone: true, syncedActivityIds: [] }),
  );
  await env.SYNC_KV.put(
    "google:tokens",
    JSON.stringify({ refreshToken: "refresh", accessToken: "access", expiresAt: Date.now() + 3_600_000 }),
  );
}

async function clearKv(): Promise<void> {
  const keys = await env.SYNC_KV.list();
  await Promise.all(keys.keys.map((key) => env.SYNC_KV.delete(key.name)));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await clearKv();
});

describe("sync formatting", () => {
  it("labels ISO weeks at year boundaries", () => {
    expect(isoWeek("2026-01-01")).toBe("2026-W01");
    expect(isoWeek("2025-12-29")).toBe("2026-W01");
    expect(isoWeek("2026-11-23")).toBe("2026-W48");
    expect(isoWeek("2026-11-29")).toBe("2026-W48"); // the week that contains Sunday the 29th starts on the 23rd
  });

  it("excludes GPS and location fields by default", () => {
    const ctx: SyncContext = { timeZone: "Asia/Tokyo", syncedAt: "2026-11-29T00:00:00Z", includeGps: false, includeTimeline: false };
    const data: ActivityData = {
      activity: { activityId: 1, activityName: "Run", startTimeLocal: "2026-11-29 07:00:00", positionLat: 1, locationName: "Tokyo" },
      detail: { activityId: 1, positionLat: 1, positionLong: 2, locationName: "Tokyo", userProfileId: 9 },
      fit: null,
    };
    const json = renderActivityDetails(data, ctx);
    expect(json).not.toContain("positionLat");
    expect(json).not.toContain("locationName");
    expect(json).not.toContain("userProfileId");
    expect(renderActivityDetails(data, { ...ctx, includeGps: true })).toContain("positionLat");
  });

  it("renders only session HR zones and reconciles lap totals", () => {
    const ctx: SyncContext = { timeZone: "Asia/Tokyo", syncedAt: "2026-11-29T00:00:00Z", includeGps: false, includeTimeline: false };
    const fit: DecodedFitFile = {
      fileName: "x.fit",
      recordCount: 2,
      sessions: [
        {
          sport: "running",
          totalTimerTime: 100,
          totalElapsedTime: 120,
          totalDistance: 1000,
          totalAscent: 11,
          avgRunningCadence: 84,
          avgHeartRate: 150,
        },
      ],
      laps: [
        { totalTimerTime: 50, totalElapsedTime: 60, totalDistance: 500, totalAscent: 5, avgRunningCadence: 80, avgHeartRate: 150 },
        { totalTimerTime: 50, totalElapsedTime: 60, totalDistance: 500, totalAscent: 5, avgRunningCadence: 88, avgHeartRate: 151 },
      ],
      timeInZone: [
        {
          referenceMesg: "session",
          referenceIndex: 0,
          hrCalcType: "percentMaxHr",
          timeInHrZone: [10, 20, 30, 40, 0, 0, 0],
          hrZoneHighBoundary: [100, 120, 140, 160, 180, 200],
        },
        ...Array.from({ length: 48 }, (_, index) => ({
          referenceMesg: "lap",
          referenceIndex: index,
          timeInHrZone: [0, 0, 0, 0, 0, 0, 0],
        })),
      ],
      distanceSplits: [{ split: 1, distanceMeters: 1000, seconds: 100, pacePerKm: "1:40", avgHeartRate: 150, avgCadence: 84 }],
    };
    const data: ActivityData = {
      activity: {
        activityId: 1,
        activityName: "Run",
        startTimeLocal: "2026-11-28 07:00:00",
        summaryDTO: { activityId: 1, averageRunCadence: 168, averageHR: 150, maxHR: 170, distance: 1000, duration: 100, averageSpeed: 10 },
      },
      detail: null,
      fit,
    };
    const markdown = renderActivity(data, ctx);
    // Index 0 is the time below zone 1, so zone 1 is 100-119 with 20 s.
    expect(markdown).toContain("below 1");
    expect(markdown).toContain("<100 bpm");
    expect(markdown).toContain("| 1 | 100–119 bpm | 0:20 |");
    expect(markdown).toContain("| 2 | 120–139 bpm | 0:30 |");
    expect(markdown).toContain("| 3 | 140–159 bpm | 0:40 |");
    expect(markdown).toContain("| 5 | 180–200 bpm | 0:00 |");
    expect(markdown).toContain("% of maximum heart rate, maximum 200 bpm");
    expect(markdown).not.toContain("Zone 48");
    expect(markdown).toContain("168 steps/min");
    expect(markdown).toContain("Lap totals vs session");
    expect(markdown).toContain("Sum of splits");
    expect(markdown).toContain("record-based");
    expect(markdown).toContain("10 m");
    expect(markdown).toContain("11 m");

    const details = JSON.parse(renderActivityDetails(data, ctx));
    expect(details.derived.hrZones.basis).toBe("percentMaxHr");
    expect(details.derived.hrZones.zones).toHaveLength(5);
    expect(details.derived.hrZones.zones[0]).toEqual({ zone: 1, seconds: 20, minBpm: 100, maxBpm: 119 });
    expect(details.derived.hrZones.belowFirstZoneSeconds).toBe(10);
    expect(details.derived.hrZones.maxHeartRate).toBe(200);
    expect(details.derived.hrZones.source).toBe("fit-session");
    expect(details.derived.lapTotals.timerTimeSum).toBe(100);
    expect(details.derived.lapTotals.ascentSum).toBe(10);
    expect(details.derived.lapTotals.session.ascent).toBe(11);
    expect(details.units.cadence).toContain("per leg");
  });

  it("reads a lactate-threshold basis and an unrecognised one without inventing numbers", () => {
    const lthr = readHrZones([
      {
        referenceMesg: "session",
        referenceIndex: 0,
        hrCalcType: "percentLthr",
        thresholdHeartRate: 170,
        maxHeartRate: 190,
        timeInHrZone: [0, 60, 120, 240, 360, 0, 0],
        hrZoneHighBoundary: [130, 148, 156, 164, 172, 190],
      },
    ]);
    expect(lthr?.basis).toBe("percentLthr");
    expect(lthr?.thresholdHeartRate).toBe(170);
    expect(describeHrZoneConfig(lthr!)).toContain("% of lactate-threshold heart rate, maximum 190 bpm, threshold 170 bpm");

    const custom = readHrZones([
      {
        referenceMesg: "session",
        referenceIndex: 0,
        hrCalcType: "custom",
        timeInHrZone: [0, 1, 2, 3, 4, 5, 0],
        hrZoneHighBoundary: [95, 118, 139, 152, 170, 188],
      },
    ]);
    expect(custom?.basis).toBe("custom");
    expect(custom?.zones.map((zone) => zone.minBpm)).toEqual([95, 118, 139, 152, 170]);
    expect(custom?.zones.at(-1)).toMatchObject({ zone: 5, minBpm: 170, maxBpm: 188 });

    const unknown = readHrZones([
      {
        referenceMesg: "session",
        referenceIndex: 0,
        hrCalcType: "somethingNew",
        timeInHrZone: [0, 1, 2, 3, 4, 5, 0],
        hrZoneHighBoundary: [90, 110, 130, 150, 170, 190],
      },
    ]);
    expect(unknown?.basis).toBe("unknown");
    expect(describeHrZoneConfig(unknown!)).toContain('unrecognised hrCalcType "somethingNew"');
    // The basis is unknown but the recorded boundaries are still reported.
    expect(unknown?.zones[1]).toEqual({ zone: 2, seconds: 2, minBpm: 110, maxBpm: 129 });
  });

  it("reports missing boundaries instead of guessing zone numbers", () => {
    const noBounds = readHrZones([
      { referenceMesg: "session", referenceIndex: 0, hrCalcType: "percentMaxHr", timeInHrZone: [0, 10, 20, 30, 0, 0, 0] },
    ]);
    expect(noBounds?.zones).toEqual([]);
    expect(noBounds?.boundariesMissing).toBe(true);
    expect(noBounds?.belowFirstZoneSeconds).toBe(0);
    expect(hrZoneRange({ zone: 1, seconds: 10 })).toBe("—");

    expect(readHrZones([{ referenceMesg: "lap", referenceIndex: 0, timeInHrZone: [1, 2] }])).toBeNull();
    expect(readHrZones(undefined)).toBeNull();
  });

  it("compares the recorded zones with the account's current settings", () => {
    const ctx = (current: unknown): SyncContext => ({
      timeZone: "Asia/Tokyo",
      syncedAt: "2026-11-29T00:00:00Z",
      includeGps: false,
      includeTimeline: false,
      currentHrZones: current as never,
    });
    const data: ActivityData = {
      activity: {
        activityId: 1,
        activityName: "Run",
        startTimeLocal: "2026-11-28 07:00:00",
        summaryDTO: { activityId: 1, averageRunCadence: 168, distance: 1000, duration: 100, averageSpeed: 10 },
      },
      detail: null,
      fit: {
        fileName: "x.fit",
        recordCount: 1,
        sessions: [{ sport: "running", totalTimerTime: 100, totalDistance: 1000 }],
        laps: [],
        timeInZone: [
          {
            referenceMesg: "session",
            referenceIndex: 0,
            hrCalcType: "percentMaxHr",
            timeInHrZone: [0, 60, 0, 0, 0, 0, 0],
            hrZoneHighBoundary: [100, 120, 140, 160, 180, 200],
          },
        ],
        distanceSplits: [],
      },
    };

    const matching = renderActivity(
      data,
      ctx({
        settings: [{ sport: "DEFAULT", method: "HR_MAX", basis: "percentMaxHr", floors: [100, 120, 140, 160, 180], maxHeartRate: 200 }],
        sportSpecific: false,
      }),
    );
    expect(matching).toContain("Current Garmin settings (DEFAULT): 100 / 120 / 140 / 160 / 180 bpm floors, maximum 200 bpm.");
    expect(matching).toContain("These match the file.");
    expect(matching).toContain("one zone profile (DEFAULT)");

    const changed = renderActivity(
      data,
      ctx({
        settings: [{ sport: "DEFAULT", method: "HR_RR", basis: "percentHrReserve", floors: [110, 125, 140, 155, 170], maxHeartRate: 190 }],
        sportSpecific: false,
      }),
    );
    expect(changed).toContain("**These differ from the file's boundaries**");

    const perSport = renderActivity(
      data,
      ctx({
        settings: [
          { sport: "DEFAULT", method: "HR_MAX", basis: "percentMaxHr", floors: [100, 120, 140, 160, 180], maxHeartRate: 200 },
          { sport: "RUNNING", method: "HR_MAX", basis: "percentMaxHr", floors: [90, 110, 130, 150, 170], maxHeartRate: 190 },
        ],
        sportSpecific: true,
      }),
    );
    expect(perSport).toContain("Current Garmin settings (RUNNING)");
    expect(perSport).toContain("sport-specific zones");

    const unavailable = renderActivity(data, { ...ctx(undefined), currentHrZones: null });
    expect(unavailable).toContain("Current Garmin settings: unavailable");
  });

  it("filters weekly totals and activities by ISO week across sports", () => {
    const ctx: SyncContext = { timeZone: "Asia/Tokyo", syncedAt: "2026-11-29T00:00:00Z", includeGps: false, includeTimeline: false };
    const totals = [
      { sport: "running", weekStarting: "2026-11-23", count: 2, distanceKm: 20, durationHours: 2, movingHours: 1.9, ascentMeters: 50, calories: 1000, avgHeartRate: 145 },
      { sport: "cycling", weekStarting: "2026-11-23", count: 1, distanceKm: 30, durationHours: 1, movingHours: 1, ascentMeters: 100, calories: 600, avgHeartRate: 130 },
      { sport: "all", weekStarting: "2026-11-23", count: 3, distanceKm: 50, durationHours: 3, movingHours: 2.9, ascentMeters: 150, calories: 1600, avgHeartRate: 140 },
    ];
    const activities = [
      { activityId: 1, activityName: "Monday Run", activityType: { typeKey: "running" }, startTimeLocal: "2026-11-23 00:10:00", distance: 10_000, duration: 3600, averageHR: 140 },
      { activityId: 2, activityName: "Sunday Run", activityType: { typeKey: "running" }, startTimeLocal: "2026-11-29 23:50:00", distance: 10_000, duration: 3600, averageHR: 150 },
      { activityId: 3, activityName: "Previous Sunday", activityType: { typeKey: "running" }, startTimeLocal: "2026-11-22 23:50:00", distance: 5000, duration: 1800, averageHR: 130 },
    ];
    const markdown = renderPeriod("week", "2026-W48", totals, activities, ctx);
    expect(markdown).toMatch(/\| running \| 2 \| 20 km/);
    expect(markdown).toContain("Monday Run");
    expect(markdown).toContain("Sunday Run");
    expect(markdown).not.toContain("Previous Sunday");
    expect(markdown).toContain("cycling");
    expect(renderPeriod("week", "2026-W48", [], [], ctx)).toContain("_No activities._");
  });

  it("adds HRV and this week's running to latest-summary", () => {
    const ctx: SyncContext = { timeZone: "Asia/Tokyo", syncedAt: "2026-11-29T00:00:00Z", includeGps: false, includeTimeline: false };
    const days = [
      {
        date: "2026-11-29",
        summary: { totalSteps: 1000, totalDistanceMeters: 8000, restingHeartRate: 50, averageStressLevel: 20, bodyBatteryHighestValue: 80, bodyBatteryLowestValue: 20 },
        sleep: { sleepTimeSeconds: 27_000, sleepScores: { overall: { value: 80 } } },
        hrv: { hrvSummary: { lastNightAvg: 58, weeklyAvg: 63, status: "BALANCED" } },
      },
    ];
    const activities = [
      { activityId: 1, activityName: "Run", activityType: { typeKey: "running" }, startTimeLocal: "2026-11-28 07:00:00", distance: 10_000, duration: 3600, averageHR: 140 },
    ];
    const markdown = renderLatestSummary(days, activities, ctx);
    expect(markdown).toContain("HRV last night");
    expect(markdown).toContain("58 ms");
    expect(markdown).toContain("BALANCED");
    expect(markdown).toContain("This week's running");
    expect(markdown).toContain("1 sessions · 10.00 km · 1:00:00");
  });
});

describe("Google OAuth", () => {
  it("builds an offline drive.file consent URL and consumes the state", async () => {
    const url = new URL(await createGoogleAuthUrl(syncEnv(), BASE));
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
    expect(url.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/google/callback`);
    const state = url.searchParams.get("state")!;
    expect(await consumeState(syncEnv(), state)).toBe(true);
    expect(await consumeState(syncEnv(), state)).toBe(false);
  });
});

describe("Drive sync", () => {
  it("writes daily and activity files idempotently without GPS", async () => {
    await seedState();
    const drive = new FakeDrive();
    installFetchMock(drive);

    const first = await runSync(syncEnv(), { trigger: "test" });
    expect(first.status).toBe("ok");
    const paths = drive.paths();
    expect(paths).toContain("Garmin/README.md");
    expect(paths).toContain("Garmin/latest-summary.md");
    expect(paths.some((path) => /^Garmin\/daily\/\d{4}-\d{2}-\d{2}\.md$/.test(path))).toBe(true);
    expect(paths).toContain("Garmin/activities/2026-11-29_123.md");
    expect(paths).toContain("Garmin/activities/details/123.json");
    expect(paths).toContain("Garmin/activities/splits/123.csv");
    expect(paths.some((path) => /^Garmin\/weekly\/\d{4}-W\d{2}\.md$/.test(path))).toBe(true);
    expect(paths.some((path) => /^Garmin\/monthly\/\d{4}-\d{2}\.md$/.test(path))).toBe(true);
    const weekly = drive.paths().find((path) => /^Garmin\/weekly\/\d{4}-W\d{2}\.md$/.test(path))!;
    expect(drive.fileAt(weekly)!.content).toContain("running");
    expect(drive.fileAt(weekly)!.content).not.toContain("_No activities._");

    const details = drive.fileAt("Garmin/activities/details/123.json")!.content;
    expect(details).not.toContain("positionLat");
    expect(details).not.toContain("locationName");
    const fileCount = drive.files.size;

    const second = await runSync(syncEnv(), { trigger: "test" });
    expect(second.status).toBe("ok");
    expect(drive.files.size).toBe(fileCount);
    expect(drive.paths().length).toBe(new Set(drive.paths()).size);
  });

  it("walks the backfill backwards from today so recent data arrives first", async () => {
    await env.SYNC_KV.put("sync:state", JSON.stringify({ enabled: true, backfillDone: false, syncedActivityIds: [] }));
    await env.SYNC_KV.put(
      "google:tokens",
      JSON.stringify({ refreshToken: "refresh", accessToken: "access", expiresAt: Date.now() + 3_600_000 }),
    );
    const drive = new FakeDrive();
    installFetchMock(drive);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Tokyo" });

    const result = await runSync(syncEnv({ SYNC_BACKFILL_DAYS: "3", SYNC_MAX_DAYS_PER_RUN: "2" }), { trigger: "test" });
    expect(result.status).toBe("ok");
    expect(drive.paths()).toContain(`Garmin/daily/${today}.md`);
    expect(drive.paths()).toContain("Garmin/latest-summary.md");
    const latest = drive.fileAt("Garmin/latest-summary.md")!.content;
    expect(latest).toContain("### Detail files");
    expect(latest).toContain("complete");
    expect((await env.SYNC_KV.get<{ backfillDone: boolean }>("sync:state", "json"))?.backfillDone).toBe(false);
  });

  it("refreshes today and latest-summary while backfilling older days", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Tokyo" });
    const dateMinus = (days: number) => {
      const value = new Date(`${today}T00:00:00Z`);
      value.setUTCDate(value.getUTCDate() - days);
      return value.toISOString().slice(0, 10);
    };
    await env.SYNC_KV.put(
      "sync:state",
      JSON.stringify({ enabled: true, backfillDone: false, dailyCursor: dateMinus(10), syncedActivityIds: [] }),
    );
    await env.SYNC_KV.put(
      "google:tokens",
      JSON.stringify({ refreshToken: "refresh", accessToken: "access", expiresAt: Date.now() + 3_600_000 }),
    );
    const drive = new FakeDrive();
    installFetchMock(drive);

    const result = await runSync(syncEnv({ SYNC_MAX_DAYS_PER_RUN: "1" }), { trigger: "test" });
    expect(result.status).toBe("ok");
    expect(drive.paths()).toContain(`Garmin/daily/${today}.md`);
    expect(drive.paths()).toContain("Garmin/latest-summary.md");
    const latest = drive.fileAt("Garmin/latest-summary.md")!.content;
    expect(latest).toContain("HRV last night");
    expect(latest).not.toContain(dateMinus(10));
  });

  it("writes sync state and the folder cache only when they change", async () => {
    await seedState();
    const drive = new FakeDrive();
    installFetchMock(drive);
    const counted = countingKv();

    // First run creates folders and the cache.
    await runSync(syncEnv({ SYNC_KV: counted.kv }), { trigger: "test" });
    counted.puts.clear();
    counted.deletes.clear();

    const result = await runSync(syncEnv({ SYNC_KV: counted.kv }), { trigger: "test" });
    expect(result.status).toBe("ok");
    // A warm cache must not be rewritten per uploaded file.
    expect(counted.puts.get("drive:folders") ?? 0).toBe(0);
    // Start, daily checkpoint, activity checkpoint, final.
    expect(counted.puts.get("sync:state") ?? 0).toBeLessThanOrEqual(4);
    const total = [...counted.puts.values()].reduce((sum, count) => sum + count, 0);
    // state 3-4 (start, daily checkpoint, optional activity checkpoint, final) + lock 1.
    expect(total).toBeLessThanOrEqual(5);
  });

  it("orders today and recent activities ahead of older unsynced ones", () => {
    const activities = [
      { activityId: "recent-synced", startTimeLocal: "2026-12-06 07:00:00" },
      { activityId: "old-unsynced", startTimeLocal: "2026-11-20 07:00:00" },
      { activityId: "new-unsynced", startTimeLocal: "2026-12-05 07:00:00" },
      { activityId: "older-unsynced", startTimeLocal: "2026-11-10 07:00:00" },
      { activityId: "today-unsynced", startTimeLocal: "2026-12-06 18:00:00" },
    ];
    const ordered = orderedCandidates(activities, ["recent-synced"], {
      today: "2026-12-06",
      recentDays: 7,
    });
    expect(ordered.map((activity) => activity.activityId)).toEqual([
      "today-unsynced",
      "new-unsynced",
      "older-unsynced",
      "old-unsynced",
      "recent-synced",
    ]);
  });

  it("gives one old backfill a fairness turn and defers a failing activity", () => {
    const activities = [
      { activityId: "today", startTimeLocal: "2026-12-06 07:00:00" },
      { activityId: "recent-a", startTimeLocal: "2026-12-05 07:00:00" },
      { activityId: "recent-b", startTimeLocal: "2026-12-04 07:00:00" },
      { activityId: "oldest", startTimeLocal: "2026-10-01 07:00:00" },
      { activityId: "old", startTimeLocal: "2026-11-01 07:00:00" },
    ];
    const fair = orderedCandidates(activities, [], {
      today: "2026-12-06",
      recentDays: 7,
      preferBackfill: true,
    });
    expect(fair[0]?.activityId).toBe("oldest");

    const deferred = orderedCandidates(activities, [], {
      today: "2026-12-06",
      recentDays: 7,
      deferId: "recent-a",
    });
    expect(deferred.map((activity) => activity.activityId)).toEqual([
      "today",
      "recent-b",
      "recent-a",
      "oldest",
      "old",
    ]);
  });

  it("classifies the JST date boundary without using UTC", () => {
    const activities = [
      { activityId: "late-jst", startTimeLocal: "2026-12-07 00:30:00" },
      { activityId: "previous-day", startTimeLocal: "2026-12-06 23:30:00" },
    ];
    const ordered = orderedCandidates(activities, [], { today: "2026-12-07", recentDays: 7 });
    expect(ordered.map((activity) => activity.activityId)).toEqual(["late-jst", "previous-day"]);
  });

  it("shows pending detail files in latest-summary without hiding the overview", () => {
    const ctx: SyncContext = {
      timeZone: "Asia/Tokyo",
      syncedAt: "2026-12-06T13:00:00Z",
      includeGps: false,
      includeTimeline: false,
    };
    const activities = [
      {
        activityId: 123,
        activityName: "Morning Run",
        activityType: { typeKey: "running" },
        startTimeLocal: "2026-12-06 07:30:00",
        distance: 10_000,
        duration: 3000,
        averageHR: 150,
      },
      {
        activityId: 456,
        activityName: "Evening Run",
        activityType: { typeKey: "running" },
        startTimeLocal: "2026-12-05 18:00:00",
        distance: 5000,
        duration: 1800,
        averageHR: 140,
      },
    ];
    const markdown = renderLatestSummary([], activities, ctx, {
      syncedIds: new Set(["123"]),
      pending: 1,
      total: 2,
      pendingRecent: 1,
      totalRecent: 2,
      today: "complete",
      backfillEvery: 4,
    });
    expect(markdown).toContain("Detail files");
    expect(markdown).toContain("Morning Run");
    expect(markdown).toContain("| 2026-12-06 | Morning Run | running | 10.00 km | 50:00 | 150 bpm | complete |");
    expect(markdown).toContain("| 2026-12-05 | Evening Run | running | 5.00 km | 30:00 | 140 bpm | pending |");
    expect(markdown).toContain("1 / 2");
  });

  it("keeps an activity unsynced when its FIT download fails, then retries it", async () => {
    await seedState();
    const seeded = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    await env.SYNC_KV.put(
      "sync:state",
      JSON.stringify({ ...seeded, lastSuccessAt: "2026-12-05T00:00:00.000Z" }),
    );
    const drive = new FakeDrive();
    const failing = installFetchMock(drive, { fitError: true });

    const first = await runSync(syncEnv(), { trigger: "test" });
    expect(first.status).toBe("partial");
    expect(first.errors?.some((error) => error.includes("FIT"))).toBe(true);
    let state = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    expect(state?.syncedActivityIds).toEqual([]);
    expect(state?.lastPartialAt).toBeTruthy();
    expect(state?.lastIncompleteActivityId).toBe("123");
    expect(state?.lastSuccessAt).toBe("2026-12-05T00:00:00.000Z");
    const latest = drive.fileAt("Garmin/latest-summary.md")!.content;
    expect(latest).toContain("Older backfill");
    expect(latest).toContain("| Older backfill | 0 / 1 | 1 |");

    failing.mockRestore();
    installFetchMock(drive);
    const second = await runSync(syncEnv(), { trigger: "test" });
    expect(second.status).toBe("ok");
    state = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    expect(state?.syncedActivityIds).toContain("123");
    expect(state?.lastIncompleteActivityId).toBeUndefined();
    expect(state?.lastSuccessAt).toBeTruthy();
  });

  it("stops after a rejected Google grant and asks for a reconnect", async () => {
    await seedState();
    const seeded = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    await env.SYNC_KV.put(
      "sync:state",
      JSON.stringify({ ...seeded, lastSuccessAt: "2026-12-05T00:00:00.000Z" }),
    );
    await env.SYNC_KV.put("google:tokens", JSON.stringify({ refreshToken: "refresh" }));
    const drive = new FakeDrive();
    installFetchMock(drive, { googleTokenError: true });

    const first = await runSync(syncEnv(), { trigger: "test" });
    expect(first.status).toBe("error");
    const state = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    expect(state?.authRequired).toBe(true);
    expect(state?.lastError).toContain("Google rejected the OAuth grant");
    expect(state?.lastSuccessAt).toBe("2026-12-05T00:00:00.000Z");

    const second = await runSync(syncEnv(), { trigger: "test" });
    expect(second.status).toBe("skipped");
    expect(second.reason).toContain("reconnect");
  });

  it("does nothing while sync is disabled", async () => {
    await seedState(false);
    const drive = new FakeDrive();
    const spy = installFetchMock(drive);
    const result = await runSync(syncEnv(), { trigger: "test" });
    expect(result).toEqual({ status: "skipped", reason: "sync is disabled" });
    expect(drive.files.size).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("sync routes", () => {
  it("requires the Access identity", async () => {
    const request = new Request(`${BASE}/sync`) as Request<unknown, IncomingRequestCfProperties>;
    const response = await worker.fetch(request, env, createExecutionContext() as unknown as ExecutionContext);
    expect(response.status).toBe(403);

    const allowed = await worker.fetch(request, env, contextWithAccess(createExecutionContext()));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ enabled: false, googleConfigured: false });
  });

  it("flags a stale full success as needing attention", async () => {
    await seedState();
    const state = await env.SYNC_KV.get<SyncState>("sync:state", "json");
    const fourHoursAgo = new Date(Date.now() - 4 * 3_600_000).toISOString();
    await env.SYNC_KV.put("sync:state", JSON.stringify({ ...state, lastSuccessAt: fourHoursAgo }));

    const response = await worker.fetch(
      new Request(`${BASE}/sync`) as Request<unknown, IncomingRequestCfProperties>,
      env,
      contextWithAccess(createExecutionContext()),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { needsAttention: boolean; lastSuccessAgeHours: number };
    expect(body.needsAttention).toBe(true);
    expect(body.lastSuccessAgeHours).toBeGreaterThanOrEqual(3);
  });
});
