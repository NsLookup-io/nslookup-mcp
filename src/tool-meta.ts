/**
 * Shared tool metadata: MCP tool annotations and per-tool security schemes.
 *
 * Every tool in this server only reads: lookups, checks and reports. None of
 * them creates, changes or deletes anything, so every tool is annotated
 * readOnlyHint: true, destructiveHint: false, idempotentHint: true.
 *
 * openWorldHint says whether the tool reaches open-ended, public entities:
 * any domain, IP, URL or registry record the caller names. The public lookup
 * tools do (true). The my_ tools only read the caller's own NsLookup.io
 * account, and status_page only reads pages hosted on NsLookup.io (false).
 *
 * securitySchemes (in each tool's _meta) tells clients that support it, such
 * as ChatGPT, which tools work anonymously ("noauth") and which need the
 * OAuth sign-in ("oauth2"). It is a hint only: the server still checks the
 * credential on every my_ call (see auth.ts and http.ts).
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** Scopes requested at sign-in; also advertised in the OAuth metadata. */
export const OAUTH_SCOPES = ["openid", "profile", "email"];

/** A read-only lookup. `openWorld`: reaches hosts/records the caller names. */
export function readOnlyAnnotations(
  title: string,
  openWorld: boolean
): ToolAnnotations {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: openWorld,
  };
}

/** _meta for a tool that works without sign-in. */
export const PUBLIC_TOOL_META = {
  securitySchemes: [{ type: "noauth" }],
};

/** _meta for a tool that needs the OAuth sign-in. */
export const SIGNED_IN_TOOL_META = {
  securitySchemes: [{ type: "oauth2", scopes: OAUTH_SCOPES }],
};
