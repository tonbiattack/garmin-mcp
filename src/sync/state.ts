/** Persistent sync state, kept in its own KV namespace. */
const STATE_KEY = "sync:state";
const LOCK_KEY = "sync:lock";
const LOCK_TTL_S = 900;

export interface SyncState {
  /** Sync only runs after the owner explicitly enables it. */
  enabled: boolean;
  /** The first run walks backwards through the backfill window. */
  backfillDone: boolean;
  /** Next calendar date to fetch in the backfill. */
  dailyCursor?: string;
  /** Activity ids already written, capped so the value stays small. */
  syncedActivityIds: string[];
  /** Activity attempts since the oldest unsynced backfill was processed. */
  activityRunsSinceBackfill?: number;
  /** Last activity whose overview was written but whose FIT did not complete. */
  lastIncompleteActivityId?: string;
  lastAttemptAt?: string;
  /** Last run with no errors at all. */
  lastSuccessAt?: string;
  /** Last run that wrote some files but had at least one failed item. */
  lastPartialAt?: string;
  lastError?: string;
  /** True after Google rejects the OAuth grant; cleared by reconnecting. */
  authRequired?: boolean;
  lastAuthErrorAt?: string;
  lastTrigger?: string;
  counts?: { days: number; activities: number; files: number };
}

export function defaultState(): SyncState {
  return { enabled: false, backfillDone: false, syncedActivityIds: [] };
}

export async function loadState(env: Env): Promise<SyncState> {
  const stored = await env.SYNC_KV.get<Partial<SyncState>>(STATE_KEY, "json");
  return { ...defaultState(), ...stored, syncedActivityIds: stored?.syncedActivityIds ?? [] };
}

export async function saveState(env: Env, state: SyncState): Promise<void> {
  await env.SYNC_KV.put(STATE_KEY, JSON.stringify(state));
}

/**
 * Best-effort lock. KV has no compare-and-set, so two invocations started in
 * the same instant can both pass; the TTL makes a crashed run recover.
 */
export async function acquireLock(env: Env): Promise<boolean> {
  if (await env.SYNC_KV.get(LOCK_KEY)) return false;
  await env.SYNC_KV.put(LOCK_KEY, String(Date.now()), { expirationTtl: LOCK_TTL_S });
  return true;
}

export async function releaseLock(env: Env): Promise<void> {
  await env.SYNC_KV.delete(LOCK_KEY);
}
