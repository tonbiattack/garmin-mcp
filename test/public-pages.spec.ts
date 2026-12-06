import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src";

const BASE = "https://garmin-mcp.example.com";

async function get(path: string): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`), env, createExecutionContext());
}

describe("public OAuth branding pages", () => {
  it("serves a homepage on the Worker origin", async () => {
    const response = await get("/home");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");

    const body = await response.text();
    expect(body).toContain("Garmin MCP");
    expect(body).toContain('href="/privacy"');
    expect(body).not.toContain("GARMIN_API_KEY");
    expect(body).not.toContain("ACCESS_AUD");
  });

  it("serves a privacy policy without secrets or health data", async () => {
    const response = await get("/privacy");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");

    const body = await response.text();
    expect(body).toContain("プライバシーポリシー");
    expect(body).toContain("Google API Services User Data Policy");
    expect(body).not.toContain("GARMIN_API_KEY");
    expect(body).not.toContain("GOOGLE_CLIENT_SECRET");
    expect(body).not.toContain("sync:state");
    expect(body).not.toContain("oauth.google");
  });

  it("does not expose the pages for non-GET requests", async () => {
    const response = await worker.fetch(new Request(`${BASE}/privacy`, { method: "POST" }), env, createExecutionContext());
    expect(response.status).toBe(404);
  });
});
