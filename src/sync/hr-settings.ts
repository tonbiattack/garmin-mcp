/**
 * Garmin's current heart-rate zone settings.
 *
 * `/biometric-service/heartRateZones/v2` answers with one entry per configured
 * sport (`DEFAULT`, or `RUNNING`, `CYCLING`… when the account has sport-specific
 * zones). Values are what Garmin uses today; the FIT file records what was used
 * when an activity was recorded, so the two can differ.
 *
 * Verified against a Personal API key on 2026-11-29:
 *   [{ "trainingMethod": "HR_MAX", "zone1Floor": 97, …, "zone5Floor": 175,
 *      "maxHeartRateUsed": 194, "restingHeartRateUsed": 83,
 *      "lactateThresholdHeartRateUsed": null, "sport": "DEFAULT" }]
 *
 * This module never writes settings back. Garmin's zones are the user's
 * decision; the sync only reports them.
 */

import type { HrZoneBasis } from "./zones";

export interface HrZoneSetting {
  /** `DEFAULT`, `RUNNING`, `CYCLING`… as Garmin names the profile. */
  sport: string;
  /** Raw `trainingMethod`, e.g. `HR_MAX`. */
  method: string;
  /** Interpretation of `method`, matching the FIT `hrCalcType` vocabulary. */
  basis: HrZoneBasis;
  floors: number[];
  maxHeartRate?: number;
  restingHeartRate?: number;
  thresholdHeartRate?: number;
  restingHeartRateAutoUpdate?: boolean;
}

export interface CurrentHrZones {
  settings: HrZoneSetting[];
  /** True when Garmin returns more than `DEFAULT`, i.e. sport-specific zones exist. */
  sportSpecific: boolean;
}

const BASIS_BY_METHOD: Record<string, HrZoneBasis> = {
  HR_MAX: "percentMaxHr",
  HR_RR: "percentHrReserve",
  LACTATE_THRESHOLD: "percentLthr",
  CUSTOM: "custom",
};

type GarminLike = { getJson<T = unknown>(path: string, query?: unknown): Promise<T | null> };

/**
 * Read the account's current zones. Returns `null` when Garmin has no settings
 * for this account or the call fails, so a sync never fails because of it.
 */
export async function readCurrentHrZones(garmin: GarminLike): Promise<CurrentHrZones | null> {
  let payload: unknown;
  try {
    payload = await garmin.getJson("/biometric-service/heartRateZones/v2");
  } catch {
    return null;
  }
  if (!Array.isArray(payload) || payload.length === 0) return null;

  const settings = payload
    .map((entry) => normalize(entry as Record<string, unknown>))
    .filter((entry): entry is HrZoneSetting => entry !== null);
  if (settings.length === 0) return null;
  return { settings, sportSpecific: settings.some((entry) => entry.sport !== "DEFAULT") };
}

function normalize(entry: Record<string, unknown>): HrZoneSetting | null {
  const floors = [1, 2, 3, 4, 5].map((zone) => numberOrUndefined(entry[`zone${zone}Floor`]));
  if (floors.every((floor) => floor === undefined)) return null;
  const method = typeof entry.trainingMethod === "string" ? entry.trainingMethod : "UNKNOWN";
  return {
    sport: typeof entry.sport === "string" ? entry.sport : "DEFAULT",
    method,
    basis: BASIS_BY_METHOD[method] ?? "unknown",
    floors: floors.filter((floor): floor is number => floor !== undefined),
    ...(numberOrUndefined(entry.maxHeartRateUsed) !== undefined && {
      maxHeartRate: numberOrUndefined(entry.maxHeartRateUsed),
    }),
    ...(numberOrUndefined(entry.restingHeartRateUsed) !== undefined && {
      restingHeartRate: numberOrUndefined(entry.restingHeartRateUsed),
    }),
    ...(numberOrUndefined(entry.lactateThresholdHeartRateUsed) !== undefined && {
      thresholdHeartRate: numberOrUndefined(entry.lactateThresholdHeartRateUsed),
    }),
    ...(typeof entry.restingHrAutoUpdateUsed === "boolean" && {
      restingHeartRateAutoUpdate: entry.restingHrAutoUpdateUsed,
    }),
  };
}

export function findHrZoneSetting(current: CurrentHrZones, sport: string): HrZoneSetting | undefined {
  const wanted = sport.toUpperCase();
  return current.settings.find((entry) => entry.sport.toUpperCase() === wanted) ?? current.settings.find((entry) => entry.sport === "DEFAULT");
}

/**
 * Compare the boundaries recorded in the file with the current settings.
 * `null` means either side is missing, so no comparison is possible.
 */
export function hrZoneBoundariesDiffer(recordedFloors: number[] | undefined, current: HrZoneSetting): boolean | null {
  if (!recordedFloors || recordedFloors.length === 0 || current.floors.length === 0) return null;
  if (recordedFloors.length !== current.floors.length) return true;
  return recordedFloors.some((floor, index) => floor !== current.floors[index]);
}

function numberOrUndefined(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}
