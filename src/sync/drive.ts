/**
 * Minimal Google Drive v3 client for the sync. Uses `drive.file`: it can only
 * see files and folders this app creates, so the Worker never reads the rest of
 * the user's Drive.
 */
import { getAccessToken, invalidateAccessToken } from "./google";

const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FOLDERS_KEY = "drive:folders";

export class DriveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

type FolderCache = Record<string, string>;

interface DriveFile {
  id: string;
  name?: string;
}

export class DriveClient {
  constructor(private readonly env: Env) {}

  /** Folder id for a slash-separated path; empty path is the root folder. */
  async ensureFolder(path: string): Promise<string> {
    const cache = await this.folders();
    const before = JSON.stringify(cache);
    if (path === "") {
      const id = await this.rootFolder(cache);
      if (JSON.stringify(cache) !== before) await this.env.SYNC_KV.put(FOLDERS_KEY, JSON.stringify(cache));
      return id;
    }

    const segments = path.split("/").filter(Boolean);
    let parent = await this.rootFolder(cache);
    let key = "";
    for (const segment of segments) {
      key = key ? `${key}/${segment}` : segment;
      const cached = cache[key];
      if (cached) {
        parent = cached;
        continue;
      }
      const found = await this.findFolder(segment, parent);
      const id = found ?? (await this.createFolder(segment, parent));
      cache[key] = id;
      parent = id;
    }
    // Every upload resolves its folder. Writing the cache unconditionally made
    // one KV write per file even when nothing changed.
    if (JSON.stringify(cache) !== before) await this.env.SYNC_KV.put(FOLDERS_KEY, JSON.stringify(cache));
    return parent;
  }

  /**
   * Create or overwrite a text file. The name and folder are the idempotency
   * key: running the same sync twice updates the same file instead of adding a
   * duplicate.
   */
  async upload(path: string, content: string, mimeType: string): Promise<{ id: string; created: boolean }> {
    try {
      return await this.uploadOnce(path, content, mimeType);
    } catch (error) {
      // A cached folder can disappear if the user removes it from Drive.
      if (error instanceof DriveError && error.status === 404) {
        await this.env.SYNC_KV.delete(FOLDERS_KEY);
        return this.uploadOnce(path, content, mimeType);
      }
      throw error;
    }
  }

  private async uploadOnce(path: string, content: string, mimeType: string) {
    const slash = path.lastIndexOf("/");
    const parent = await this.ensureFolder(slash === -1 ? "" : path.slice(0, slash));
    const name = slash === -1 ? path : path.slice(slash + 1);
    const existing = await this.findFile(name, parent);

    if (existing) {
      const response = await this.request(`${UPLOAD}/${existing}?uploadType=media&fields=id`, {
        method: "PATCH",
        headers: { "content-type": `${mimeType}; charset=UTF-8` },
        body: content,
      });
      const json = (await response.json()) as DriveFile;
      return { id: json.id ?? existing, created: false };
    }

    const boundary = `garmin_${crypto.randomUUID()}`;
    const metadata = JSON.stringify({ name, parents: [parent], mimeType });
    const body =
      `--${boundary}\r\n` +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
      `${content}\r\n` +
      `--${boundary}--`;
    const response = await this.request(`${UPLOAD}?uploadType=multipart&fields=id`, {
      method: "POST",
      headers: { "content-type": `multipart/related; boundary=${boundary}` },
      body,
    });
    const json = (await response.json()) as DriveFile;
    return { id: json.id, created: true };
  }

  private async rootFolder(cache: FolderCache): Promise<string> {
    if (this.env.GOOGLE_DRIVE_FOLDER_ID) {
      cache[""] = this.env.GOOGLE_DRIVE_FOLDER_ID;
      return cache[""];
    }
    if (cache[""]) return cache[""];
    const name = this.env.SYNC_DRIVE_FOLDER || "Garmin";
    const found = await this.findFolder(name, "root");
    const id = found ?? (await this.createFolder(name, "root"));
    cache[""] = id;
    return id;
  }

  private async folders(): Promise<FolderCache> {
    return (await this.env.SYNC_KV.get<FolderCache>(FOLDERS_KEY, "json")) ?? {};
  }

  private async findFolder(name: string, parent: string): Promise<string | undefined> {
    const files = await this.query(
      `name = ${quote(name)} and mimeType = ${quote(FOLDER_MIME)} and ${quote(parent)} in parents and trashed = false`,
    );
    return files[0]?.id;
  }

  private async createFolder(name: string, parent: string): Promise<string> {
    const response = await this.request(`${API}?fields=id`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
    });
    const json = (await response.json()) as DriveFile;
    if (!json.id) throw new DriveError("Google Drive did not return a folder id.", 502);
    return json.id;
  }

  private async findFile(name: string, parent: string): Promise<string | undefined> {
    const files = await this.query(`name = ${quote(name)} and ${quote(parent)} in parents and trashed = false`);
    return files[0]?.id;
  }

  private async query(q: string): Promise<DriveFile[]> {
    const url = new URL(API);
    url.search = new URLSearchParams({
      q,
      fields: "files(id,name)",
      pageSize: "10",
      spaces: "drive",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
    }).toString();
    const response = await this.request(url.toString(), { method: "GET" });
    const json = (await response.json()) as { files?: DriveFile[] };
    return json.files ?? [];
  }

  /** Authenticated request with one refresh and retries for transient failures. */
  private async request(url: string, init: RequestInit, canRetryAuth = true): Promise<Response> {
    let lastError: DriveError | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = await getAccessToken(this.env);
      const response = await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
      });
      if (response.status === 401 && canRetryAuth) {
        await invalidateAccessToken(this.env);
        return this.request(url, init, false);
      }
      if (response.ok) return response;

      const detail = (await response.text().catch(() => "")).slice(0, 300);
      lastError = new DriveError(
        response.status === 404
          ? "Google Drive file or folder was not found (404)."
          : `Google Drive request failed (HTTP ${response.status}).${detail ? ` ${detail}` : ""}`,
        response.status,
      );
      if (response.status !== 429 && response.status < 500) throw lastError;
      await sleep(250 * 2 ** attempt);
    }
    throw lastError ?? new DriveError("Google Drive request failed.", 502);
  }
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
