/**
 * Owner-only routes for the optional Google Drive sync. Cloudflare Access
 * protects these paths; without an Access identity for this application they
 * fail closed. The callback from Google is a normal browser navigation, so the
 * Access cookie is present when Google redirects the owner back.
 */
import { isOwner } from "../auth/access";
import { runSync } from "./engine";
import { clearTokens, consumeState, createGoogleAuthUrl, driveRedirectUri, exchangeCode, googleConfigured, loadTokens, revokeGoogle } from "./google";
import { loadState, saveState } from "./state";

/** Warn when no run has completed without errors for this long. */
const STALE_HOURS = 3;

export async function handleSyncRoutes(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!isOwner(env, ctx)) {
    return page("Access required", "Sign in through Cloudflare Access to manage Drive sync.", 403);
  }
  const url = new URL(request.url);
  if (request.method === "POST" && request.headers.get("origin") && new URL(request.headers.get("origin")!).host !== url.host) {
    return page("Cross-origin request blocked", "Open the sync page from the Worker URL.", 403);
  }

  try {
    switch (url.pathname) {
      case "/sync":
        return status(env);
      case "/sync/setup":
        return setup(env, url);
      case "/sync/run":
        if (request.method !== "POST") return methodNotAllowed();
        return Response.json(await runSync(env, { trigger: "manual" }));
      case "/sync/enable":
        if (request.method !== "POST") return methodNotAllowed();
        return setEnabled(env, true);
      case "/sync/disable":
        if (request.method !== "POST") return methodNotAllowed();
        return setEnabled(env, false);
      case "/oauth/google/start":
        if (request.method !== "GET") return methodNotAllowed();
        if (!googleConfigured(env)) {
          return page("Google is not configured", "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.", 503);
        }
        return Response.redirect(await createGoogleAuthUrl(env, url.origin), 302);
      case "/oauth/google/callback":
        return callback(env, url);
      case "/oauth/google/revoke":
        if (request.method !== "POST") return methodNotAllowed();
        return revoke(env);
      default:
        return new Response("Not found", { status: 404 });
    }
  } catch (error) {
    return page("Sync error", escape(error instanceof Error ? error.message : String(error)), 500);
  }
}

async function status(env: Env): Promise<Response> {
  const state = await loadState(env);
  const lastSuccessAgeHours = hoursSince(state.lastSuccessAt);
  return Response.json({
    googleConfigured: googleConfigured(env),
    googleConnected: Boolean(await loadTokens(env)),
    enabled: state.enabled,
    backfillDone: state.backfillDone,
    lastAttemptAt: state.lastAttemptAt,
    lastSuccessAt: state.lastSuccessAt,
    lastSuccessAgeHours,
    needsAttention: Boolean(
      state.authRequired || (state.enabled && (lastSuccessAgeHours === null || lastSuccessAgeHours >= STALE_HOURS)),
    ),
    lastPartialAt: state.lastPartialAt,
    lastError: state.lastError,
    authRequired: Boolean(state.authRequired),
    lastAuthErrorAt: state.lastAuthErrorAt,
    lastTrigger: state.lastTrigger,
    counts: state.counts,
    timeZone: env.TIMEZONE || "UTC",
    folder: env.GOOGLE_DRIVE_FOLDER_ID ? "configured folder" : env.SYNC_DRIVE_FOLDER || "Garmin",
    includeGps: String(env.SYNC_INCLUDE_GPS) === "true",
    includeTimeline: String(env.SYNC_INCLUDE_TIMELINE) === "true",
  });
}

async function setup(env: Env, url: URL): Promise<Response> {
  const state = await loadState(env);
  const connected = Boolean(await loadTokens(env));
  const configured = googleConfigured(env);
  const authRequired = Boolean(state.authRequired);
  const lastSuccessAgeHours = hoursSince(state.lastSuccessAt);
  const stale = state.enabled && (lastSuccessAgeHours === null || lastSuccessAgeHours >= STALE_HOURS);
  const justConnected = url.searchParams.get("connected") === "1";
  const last = state.lastSuccessAt ? `Last full success: ${escape(state.lastSuccessAt)}` : "No fully successful sync yet.";
  const partial = state.lastPartialAt ? `Last partial success: ${escape(state.lastPartialAt)}` : "No partial sync yet.";
  const error = state.lastError ? `<p class=warn>Last error: ${escape(state.lastError)}</p>` : "";
  const folder = env.GOOGLE_DRIVE_FOLDER_ID ? "the folder configured in GOOGLE_DRIVE_FOLDER_ID" : `the private “${escape(env.SYNC_DRIVE_FOLDER || "Garmin")}” folder in My Drive`;
  const connect = configured
    ? connected && !authRequired
      ? "<p class=ok>Google Drive is connected.</p>"
      : `<p><a class=button href="/oauth/google/start">Connect Google Drive</a></p>`
    : `<p class=warn>Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET as Worker secrets first. See docs/google-drive-sync.ja.md.</p>`;
  const reconnect = authRequired
    ? "<p class=warn>Google rejected the OAuth grant. The refresh token may have been revoked or expired. Connect Google Drive again; scheduled sync is paused until then.</p>"
    : "";
  const staleWarning =
    stale && !authRequired
      ? `<p class=warn>No fully successful sync ${lastSuccessAgeHours === null ? "yet" : `for ${lastSuccessAgeHours} hours`}. Check the last error and the Drive connection.</p>`
      : "";

  const controls = connected && !authRequired
    ? `<form method="post" action="/sync/run"><button>Run sync now</button></form>
       <form method="post" action="${state.enabled ? "/sync/disable" : "/sync/enable"}"><button>${state.enabled ? "Disable scheduled sync" : "Enable scheduled sync"}</button></form>
       <form method="post" action="/oauth/google/revoke"><button class=secondary>Disconnect Google Drive</button></form>`
    : "";

  return page(
    "Garmin Drive sync",
    `<h1>Garmin → Google Drive</h1>
${justConnected ? "<p class=ok>Google Drive connected.</p>" : ""}
${reconnect}
${staleWarning}
${connect}
<p>Files are written to ${folder}. GPS and location names stay out unless <code>SYNC_INCLUDE_GPS</code> is true.</p>
<dl>
  <dt>Sync enabled</dt><dd>${state.enabled ? "yes" : "no"}</dd>
  <dt>Backfill complete</dt><dd>${state.backfillDone ? "yes" : "in progress"}</dd>
  <dt>Last attempt</dt><dd>${escape(state.lastAttemptAt ?? "never")}</dd>
  <dt>Last full success</dt><dd>${escape(state.lastSuccessAt ?? "never")}</dd>
  <dt>Last partial success</dt><dd>${escape(state.lastPartialAt ?? "never")}</dd>
  <dt>Google auth</dt><dd>${authRequired ? "reconnect required" : "ok"}</dd>
  <dt>Last counts</dt><dd>${state.counts ? escape(JSON.stringify(state.counts)) : "—"}</dd>
</dl>
${error}
<p class=muted>${last}<br>${partial}</p>
<div class=actions>${controls}</div>
<p class=muted>Status JSON: <a href="/sync">/sync</a>. The hourly cron runs only while sync is enabled.</p>`,
  );
}

async function setEnabled(env: Env, enabled: boolean): Promise<Response> {
  if (enabled && !(await loadTokens(env))) {
    return page("Connect Google first", "Connect Google Drive before enabling sync.", 400);
  }
  const state = await loadState(env);
  state.enabled = enabled;
  if (enabled) state.lastError = undefined;
  await saveState(env, state);
  return redirect("/sync/setup");
}

async function callback(env: Env, url: URL): Promise<Response> {
  const error = url.searchParams.get("error");
  if (error) return page("Google authorization failed", escape(error), 400);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!(await consumeState(env, state))) return page("Invalid state", "Start the connection again from /sync/setup.", 400);
  if (!code) return page("Missing code", "Google did not return an authorization code.", 400);
  await exchangeCode(env, code, driveRedirectUri(url.origin));
  const next = await loadState(env);
  next.authRequired = false;
  next.lastAuthErrorAt = undefined;
  next.lastError = undefined;
  await saveState(env, next);
  return redirect("/sync/setup?connected=1");
}

async function revoke(env: Env): Promise<Response> {
  await revokeGoogle(env);
  await clearTokens(env);
  const state = await loadState(env);
  state.enabled = false;
  state.backfillDone = false;
  state.dailyCursor = undefined;
  state.syncedActivityIds = [];
  state.lastError = "Google Drive disconnected.";
  state.authRequired = false;
  state.lastAuthErrorAt = undefined;
  state.lastPartialAt = undefined;
  await saveState(env, state);
  await env.SYNC_KV.delete("drive:folders");
  return redirect("/sync/setup");
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function methodNotAllowed(): Response {
  return new Response("Method not allowed", { status: 405 });
}

function page(title: string, body: string, statusCode = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 34rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; }
  dt { font-weight: 600; } dd { margin: 0; }
  .actions form { display: inline-block; margin: .25rem .5rem .25rem 0; }
  a.button, button { display: inline-block; padding: .6rem 1.1rem; font: inherit; border-radius: .4rem; border: 1px solid; cursor: pointer; text-decoration: none; color: inherit; background: transparent; }
  .secondary { opacity: .8; }
  .ok { padding: .6rem .8rem; border-left: 4px solid #2e7d32; }
  .warn { padding: .6rem .8rem; border-left: 4px solid orange; }
  .muted { opacity: .7; font-size: .9rem; }
</style>
${body}
</html>`,
    { status: statusCode, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" } },
  );
}

function hoursSince(iso: string | undefined): number | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / 3_600_000));
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
