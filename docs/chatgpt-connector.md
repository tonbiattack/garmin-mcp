# ChatGPT connector compatibility

Status checked on 2026-11-29 against OpenAI's documentation. Plan names, platform support and menus change often: re-check the links before relying on this page.

Sources:

- [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) (OpenAI Help Center)
- [Connect and test your plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt) (OpenAI developer docs)

## Summary

| Environment | Custom MCP server support | Source |
|---|---|---|
| ChatGPT Business (web) | Yes, full MCP; only admins/owners create and publish | Help Center, "Availability and requirements" |
| ChatGPT Enterprise / Edu (web) | Yes, full MCP; RBAC controls who can create connections | Help Center, "Availability and requirements" |
| ChatGPT Pro (web) | Can connect custom MCP servers with read/fetch permissions; full MCP is not included | Help Center FAQ |
| ChatGPT Plus | Not listed as supported | Help Center |
| Mobile (Android and iOS) | **No**: "Can I connect custom MCP servers on mobile? No - web only." | Help Center FAQ |
| Desktop app | Not documented; the Help Center says "on ChatGPT web" | Help Center |

Other official points:

- There are no geo restrictions.
- Search and fetch tools are no longer required for a connection.
- A public HTTPS streamable HTTP endpoint (typically `/mcp`) or a [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) is required. Local servers are not reachable directly.
- If OAuth is used, ChatGPT recommends refresh tokens and the `offline_access` scope advertised in the discovery metadata. Without them, access can end when the original authorization expires.

## Does this server meet the requirements?

| Requirement | This server | Status |
|---|---|---|
| Public HTTPS endpoint with streamable HTTP at `/mcp` | Cloudflare Worker URL + `/mcp` | Implemented |
| OAuth discovery metadata | `/.well-known/oauth-authorization-server` | Verified locally |
| Refresh tokens | `grant_types_supported` includes `refresh_token` | Verified locally |
| `offline_access` advertised | `scopes_supported` includes `garmin:read` and `offline_access` | Verified locally |
| Read-only tools | 26 tools with `readOnlyHint` | Implemented and tested |
| `/authorize` reachable by the user's browser only | Cloudflare Access on `/authorize`; `/mcp`, `/token`, `/register` and metadata stay public | Implemented and tested |
| Tool definitions | Names, descriptions and input schemas are present | Implemented and tested |

The metadata check was a local `pnpm dev` request on 2026-11-29:

```json
{
  "scopes_supported": ["garmin:read", "offline_access"],
  "grant_types_supported": ["authorization_code", "refresh_token"]
}
```

So the OAuth part is compatible on paper. The plan gate and the mobile restriction are OpenAI-side limits, not something this server can work around.

## Setup (Business / Enterprise / Edu, web)

1. Confirm the workspace permission **Create plugins with MCPs** is enabled. Business: only admins/owners can create and publish. Enterprise/Edu: an admin can grant creation permission with RBAC.
2. Open [ChatGPT Plugins](https://chatgpt.com/plugins) and select the plus button → **Add custom MCP server**.
3. Enter a name and description.
4. Under **Connection**, enter `https://garmin-mcp.<your-subdomain>.workers.dev/mcp`. (A Secure MCP Tunnel is only useful if the Worker is not public; this server needs a public endpoint anyway.)
5. Choose OAuth as the authentication method. ChatGPT discovers the authorization server from `/.well-known/oauth-protected-resource/mcp`.
6. Accept the risk warning and select **Create as a plugin**. ChatGPT scans the tools.
7. When prompted, authorize in the browser: sign in to Cloudflare Access with the one-time PIN, review the consent page and select **Allow**.
8. Install the plugin, start a new chat, type `@` and select it. Try "Summarize my latest run" or "How did I sleep last night?".
9. Business admins/owners and Enterprise/Edu admins publish the plugin for the workspace. Enterprise/Edu can then restrict who gets it with RBAC.

## Known limitations

- **Plan gate:** Plus is not listed as supported. Pro is limited to read/fetch custom MCP servers per the FAQ, and full MCP is Business/Enterprise/Edu. A personal Plus account cannot connect this server as documented.
- **No mobile:** the Android and iOS apps cannot connect custom MCP servers. "Use it on my phone" is not possible through the ChatGPT app. Use Claude's mobile app or another MCP client, and treat that as unverified until tried.
- **Web only:** the Help Center describes connections on ChatGPT web. Desktop-app support is not documented.
- **Frozen tool snapshot:** after a server changes its tool list or schemas, an admin must refresh and republish; otherwise calls can fail. This server changes rarely, but a fork that adds tools should know.
- **Workspace policy:** the admin can disable apps or specific tools, and account policies still apply.

## Workarounds

- Use **Claude web**, where this server's OAuth flow is tested end to end (see the main README).
- Use **Claude Code** or another local MCP client against the same Worker URL.
- If ChatGPT is required, use a **Business or Enterprise/Edu workspace on the web** and have an admin publish the plugin.
- For phone-only use, do not promise ChatGPT support. Track it in the compatibility matrix until OpenAI documents mobile support.

## Verification status in this fork

- OpenAI documentation: checked 2026-11-29.
- OAuth metadata and refresh-token advertising: verified locally with `wrangler dev`.
- ChatGPT connection, tool scan and an actual run analysis: **not tested**. This environment has no ChatGPT Business/Enterprise workspace and no deployed Worker.
- The plan matrix above is therefore documentation-based, not an empirical connection result. Update it if you test a workspace.
