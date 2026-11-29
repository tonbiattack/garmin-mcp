/**
 * Google OAuth for the optional Drive sync. The Worker acts as a single-user
 * web application: it stores one refresh token in KV and never exposes it to
 * the browser or the MCP client.
 */
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const TOKENS_KEY = "google:tokens";
const STATE_PREFIX = "google:state:";

/** drive.file: only files this app creates or opens. No full-Drive access. */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export interface GoogleTokens {
  refreshToken: string;
  accessToken?: string;
  /** Epoch milliseconds; refresh a minute early. */
  expiresAt?: number;
  scope?: string;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly status = 500,
  ) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export function googleConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

export function driveRedirectUri(origin: string): string {
  return `${origin}/oauth/google/callback`;
}

/** Build the consent URL and remember the state value for ten minutes. */
export async function createGoogleAuthUrl(env: Env, origin: string): Promise<string> {
  const state = crypto.randomUUID();
  await env.SYNC_KV.put(`${STATE_PREFIX}${state}`, "1", { expirationTtl: 600 });
  const url = new URL(AUTH_ENDPOINT);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID ?? "",
    redirect_uri: driveRedirectUri(origin),
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    // Ask again so a re-connect always returns a refresh token.
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  }).toString();
  return url.toString();
}

export async function consumeState(env: Env, state: string): Promise<boolean> {
  if (!state) return false;
  const key = `${STATE_PREFIX}${state}`;
  const exists = await env.SYNC_KV.get(key);
  if (!exists) return false;
  await env.SYNC_KV.delete(key);
  return true;
}

export async function exchangeCode(env: Env, code: string, redirectUri: string): Promise<GoogleTokens> {
  const response = await tokenRequest(env, {
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  if (!response.refresh_token) {
    throw new GoogleAuthError(
      "Google did not return a refresh token. Remove the app from your Google account and connect again.",
      400,
    );
  }
  const tokens: GoogleTokens = {
    refreshToken: response.refresh_token,
    accessToken: response.access_token,
    expiresAt: Date.now() + response.expires_in * 1000 - 60_000,
    scope: response.scope,
  };
  await saveTokens(env, tokens);
  return tokens;
}

export async function loadTokens(env: Env): Promise<GoogleTokens | null> {
  return env.SYNC_KV.get<GoogleTokens>(TOKENS_KEY, "json");
}

export async function saveTokens(env: Env, tokens: GoogleTokens): Promise<void> {
  await env.SYNC_KV.put(TOKENS_KEY, JSON.stringify(tokens));
}

export async function clearTokens(env: Env): Promise<void> {
  await env.SYNC_KV.delete(TOKENS_KEY);
}

/** Return a valid access token, refreshing it when it is about to expire. */
export async function getAccessToken(env: Env): Promise<string> {
  const tokens = await loadTokens(env);
  if (!tokens) throw new GoogleAuthError("Google Drive is not connected. Open /sync/setup and connect it.", 401);
  if (tokens.accessToken && (tokens.expiresAt ?? 0) > Date.now()) return tokens.accessToken;

  const response = await tokenRequest(env, {
    grant_type: "refresh_token",
    refresh_token: tokens.refreshToken,
  });
  const next: GoogleTokens = {
    ...tokens,
    accessToken: response.access_token,
    expiresAt: Date.now() + response.expires_in * 1000 - 60_000,
    scope: response.scope ?? tokens.scope,
  };
  await saveTokens(env, next);
  return response.access_token;
}

/** Drop only the short-lived access token so the next call refreshes it. */
export async function invalidateAccessToken(env: Env): Promise<void> {
  const tokens = await loadTokens(env);
  if (!tokens) return;
  await saveTokens(env, { refreshToken: tokens.refreshToken, scope: tokens.scope });
}

export async function revokeGoogle(env: Env): Promise<void> {
  const tokens = await loadTokens(env);
  if (tokens) {
    await fetch(`${REVOKE_ENDPOINT}?token=${encodeURIComponent(tokens.refreshToken)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }).catch(() => undefined);
  }
  await clearTokens(env);
}

async function tokenRequest(env: Env, fields: Record<string, string>): Promise<TokenResponse> {
  if (!googleConfigured(env)) {
    throw new GoogleAuthError("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured.", 503);
  }
  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID ?? "",
    client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
    ...fields,
  });
  let lastError: GoogleAuthError | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
    });
    const text = await response.text();
    if (response.ok) {
      const json = JSON.parse(text) as TokenResponse;
      if (!json.access_token) throw new GoogleAuthError("Google's token endpoint returned no access token.", 502);
      return json;
    }
    const detail = text.slice(0, 300);
    lastError = new GoogleAuthError(
      response.status === 400 || response.status === 401
        ? "Google rejected the OAuth grant. Connect Drive again."
        : `Google's token endpoint failed (HTTP ${response.status}).${detail ? ` ${detail}` : ""}`,
      response.status === 400 || response.status === 401 ? 401 : 502,
    );
    if (response.status < 500 && response.status !== 429) break;
  }
  throw lastError ?? new GoogleAuthError("Google's token endpoint failed.", 502);
}
