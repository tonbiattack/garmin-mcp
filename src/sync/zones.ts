/**
 * Heart-rate zone interpretation.
 *
 * Garmin does not expose the user's zone settings through the Personal API:
 * `/biometric-service/heartRateZones`, `/userprofile-service/userprofile/user-settings`
 * and the other candidates all answer 404 (checked 2026-11-29). The only
 * first-hand record of the zones used for an activity is the FIT file itself,
 * in the session's `time_in_zone` message.
 *
 * Shape of that message, as written by a Forerunner 165 Music and confirmed
 * against Garmin Connect's activity page (2026-11-29):
 *
 *   timeInHrZone[0]            seconds below the first zone (Garmin omits this row)
 *   timeInHrZone[i]            seconds in zone i, for i = 1..zoneCount
 *   hrZoneHighBoundary[0..]    the floor of each zone in bpm
 *   hrZoneHighBoundary[last]   the maximum heart rate, i.e. the top zone's cap
 *
 * With %HRmax and five zones the file holds `[97, 116, 136, 155, 175, 194]`
 * for a 194 bpm maximum: 50 %, 60 %, 70 %, 80 % and 90 % of maximum, then the
 * maximum itself. Garmin Connect shows zone 1 as "97–115 bpm", zone 3 as
 * "136–154 bpm" and zone 5 as "175–194 bpm", and its per-zone times equal
 * timeInHrZone[1..5] exactly. Reading index i as zone i (the obvious guess)
 * shifts every zone by one and is wrong.
 */

export type HrZoneBasis = "percentMaxHr" | "percentHrReserve" | "percentLthr" | "custom" | "unknown";

export interface HrZone {
  /** Zone number as Garmin labels it: 1..zoneCount. */
  zone: number;
  seconds: number;
  /** Inclusive lower bound in bpm; omitted when the file has no boundaries. */
  minBpm?: number;
  /** Inclusive upper bound in bpm; omitted for a non-final zone without a bound. */
  maxBpm?: number;
}

export interface HrZoneReport {
  /** How the zones were derived, from the file's `hrCalcType`. */
  basis: HrZoneBasis;
  /** Raw `hrCalcType` value, kept so an unknown basis is visible. */
  rawBasis?: string;
  /** Zones the file describes, with their times, in order. */
  zones: HrZone[];
  /**
   * True when the file has zone times but no boundaries. The zone times cannot
   * be labelled without them, so `zones` is empty rather than guessed.
   */
  boundariesMissing?: boolean;
  /** Seconds below zone 1; Garmin does not show this row. */
  belowFirstZoneSeconds?: number;
  /** Zone floors in bpm, as recorded. */
  floors?: number[];
  maxHeartRate?: number;
  restingHeartRate?: number;
  thresholdHeartRate?: number;
  /** Always `fit-session`: this is what the watch recorded, not current settings. */
  source: "fit-session";
}

const BASIS_BY_CALC_TYPE: Record<string, HrZoneBasis> = {
  percentMaxHr: "percentMaxHr",
  percentHrr: "percentHrReserve",
  percentLthr: "percentLthr",
  custom: "custom",
};

const BASIS_LABEL: Record<HrZoneBasis, string> = {
  percentMaxHr: "% of maximum heart rate",
  percentHrReserve: "% of heart-rate reserve",
  percentLthr: "% of lactate-threshold heart rate",
  custom: "custom bpm values",
  unknown: "unknown basis",
};

export function hrZoneBasisLabel(basis: HrZoneBasis): string {
  return BASIS_LABEL[basis];
}

/**
 * Read the session's `time_in_zone` message. Returns `null` when the file has
 * no session message, so callers can say "not recorded" instead of inventing
 * zones.
 */
export function readHrZones(timeInZone: unknown[] | undefined): HrZoneReport | null {
  const messages = (timeInZone ?? []) as Array<Record<string, unknown>>;
  const message =
    messages.find((item) => item.referenceMesg === "session" && Number(item.referenceIndex ?? 0) === 0) ??
    messages.find((item) => item.referenceMesg === "session");
  const times = message?.timeInHrZone;
  if (!message || !Array.isArray(times)) return null;

  const rawBounds = Array.isArray(message.hrZoneHighBoundary) ? (message.hrZoneHighBoundary as unknown[]) : [];
  const bounds = rawBounds.map((value) => Number(value)).filter((value) => Number.isFinite(value));
  const seconds = times.map((value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : 0;
  });

  // The last boundary is the maximum heart rate, so the zones are the entries
  // before it. Without boundaries the zone times cannot be labelled, so report
  // that instead of guessing how many zones the device uses.
  const zoneCount = bounds.length > 1 ? Math.min(bounds.length - 1, Math.max(seconds.length - 1, 0)) : 0;
  const floors = bounds.length > 1 ? bounds.slice(0, bounds.length - 1) : undefined;
  const maxHeartRate = numberOrUndefined(message.maxHeartRate) ?? (bounds.length > 1 ? bounds.at(-1) : undefined);

  const zones: HrZone[] = [];
  for (let index = 1; index <= zoneCount; index++) {
    const minBpm = floors?.[index - 1];
    const next = floors?.[index];
    const maxBpm = next !== undefined ? next - 1 : (floors ? (maxHeartRate ?? bounds.at(-1)) : undefined);
    zones.push({
      zone: index,
      seconds: seconds[index] ?? 0,
      ...(minBpm !== undefined && { minBpm }),
      ...(maxBpm !== undefined && { maxBpm }),
    });
  }

  const rawBasis = typeof message.hrCalcType === "string" ? message.hrCalcType : undefined;
  return {
    basis: (rawBasis ? BASIS_BY_CALC_TYPE[rawBasis] : undefined) ?? "unknown",
    ...(rawBasis && { rawBasis }),
    zones,
    ...(zones.length === 0 && seconds.length > 1 && { boundariesMissing: true }),
    ...(seconds[0] !== undefined && { belowFirstZoneSeconds: seconds[0] }),
    ...(floors && { floors }),
    ...(maxHeartRate !== undefined && { maxHeartRate }),
    ...(numberOrUndefined(message.restingHeartRate) !== undefined && {
      restingHeartRate: numberOrUndefined(message.restingHeartRate),
    }),
    ...(numberOrUndefined(message.thresholdHeartRate) !== undefined && {
      thresholdHeartRate: numberOrUndefined(message.thresholdHeartRate),
    }),
    source: "fit-session",
  };
}

/** "97–115 bpm", "≤96 bpm" or "—" when the file has no boundaries. */
export function hrZoneRange(zone: HrZone, belowFirstZone = false): string {
  if (belowFirstZone) return zone.minBpm !== undefined ? `<${zone.minBpm} bpm` : "—";
  if (zone.minBpm !== undefined && zone.maxBpm !== undefined) return `${zone.minBpm}–${zone.maxBpm} bpm`;
  if (zone.minBpm !== undefined) return `≥${zone.minBpm} bpm`;
  if (zone.maxBpm !== undefined) return `≤${zone.maxBpm} bpm`;
  return "—";
}

/**
 * One line describing how the zones were derived, e.g.
 * "% of maximum heart rate, maximum 194 bpm (recorded in the FIT file)".
 */
export function describeHrZoneConfig(report: HrZoneReport): string {
  const parts = [hrZoneBasisLabel(report.basis)];
  if (report.maxHeartRate !== undefined) parts.push(`maximum ${report.maxHeartRate} bpm`);
  if (report.thresholdHeartRate !== undefined) parts.push(`threshold ${report.thresholdHeartRate} bpm`);
  if (report.basis === "percentHrReserve" && report.restingHeartRate !== undefined) {
    parts.push(`resting ${report.restingHeartRate} bpm`);
  }
  if (report.basis === "custom") parts.push("boundaries from the device");
  if (report.rawBasis && report.basis === "unknown") parts.push(`unrecognised hrCalcType "${report.rawBasis}"`);
  return `${parts.join(", ")} (recorded in the FIT file)`;
}

function numberOrUndefined(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}
