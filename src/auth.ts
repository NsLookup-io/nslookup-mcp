import { createRemoteJWKSet, jwtVerify } from "jose";

/**
 * OAuth 2.1 resource-server support (RFC 9728 protected-resource metadata +
 * bearer-token validation) for the hosted MCP endpoint.
 *
 * The MCP server is a pure RESOURCE server: the authorization server is the
 * existing Keycloak realm. Two credential kinds are accepted:
 *  - `nslk_...` personal access tokens — opaque, passed through to portal-api
 *    which is the validating authority (sha256 lookup there);
 *  - Keycloak JWTs — validated locally (signature via the realm JWKS, issuer,
 *    exp). Audience is deliberately NOT enforced: portal-api itself skips the
 *    audience check unless KEYCLOAK_AUDIENCE is set (Keycloak access tokens
 *    typically carry aud=account), so enforcing it here would reject tokens
 *    the backend accepts.
 */

// Token issuer used for JWT validation (signature via JWKS, issuer, exp).
export const KEYCLOAK_ISSUER = (
  process.env.KEYCLOAK_ISSUER || "https://auth.nslookup.io/realms/nslookup-io"
).replace(/\/+$/, "");

// Keycloak realm base URL used to fetch the realm's openid-configuration for
// the self-issued authorization-server metadata. For Keycloak the realm URL
// IS the token issuer, so this defaults to KEYCLOAK_ISSUER (back-compat) and
// KEYCLOAK_REALM_URL only needs setting if the two ever diverge.
export const KEYCLOAK_REALM_URL = (
  process.env.KEYCLOAK_REALM_URL || KEYCLOAK_ISSUER
).replace(/\/+$/, "");

// Which authorization server the protected-resource metadata names:
// "self" (default) = this server's origin; "keycloak" = KEYCLOAK_ISSUER, with
// the deployment routing Keycloak's RFC 8414 path-insertion metadata URL to
// this server (see oauth-metadata.ts). "keycloak" needs MCP_RESOURCE_URL.
export const OAUTH_ISSUER_MODE: "self" | "keycloak" = (() => {
  const raw = (process.env.OAUTH_ISSUER || "self").trim().toLowerCase();
  if (raw === "self" || raw === "keycloak") {
    if (raw === "keycloak" && !process.env.MCP_RESOURCE_URL) {
      console.warn(
        "OAUTH_ISSUER=keycloak without MCP_RESOURCE_URL: the metadata served on Keycloak's host will point registration at that host"
      );
    }
    return raw;
  }
  console.warn(`Unknown OAUTH_ISSUER "${raw}", using "self"`);
  return "self";
})();

// The single pre-registered PUBLIC Keycloak client returned by the DCR shim.
// (A public client is required — no Keycloak DCR is enabled.)
export const KEYCLOAK_CLIENT_ID =
  process.env.KEYCLOAK_CLIENT_ID || "nslookup-io-mcp";

export const RESOURCE_DOCUMENTATION = "https://www.nslookup.io/mcp";

export const PORTAL_TOOL_PREFIX = "my_";

// Same JWKS caching parameters as portal-api's JwtAuthGuard. Lazy: no network
// I/O happens until the first JWT actually needs verifying.
const jwks = createRemoteJWKSet(
  new URL(`${KEYCLOAK_ISSUER}/protocol/openid-connect/certs`),
  {
    cacheMaxAge: 10 * 60 * 1000,
    cooldownDuration: 30 * 1000,
  }
);

export interface AuthContext {
  /** True when the request carries a credential we can forward upstream. */
  authenticated: boolean;
  /** The raw bearer credential (JWT or nslk_ PAT), forwarded as-is. */
  token?: string;
  method?: "pat" | "jwt";
  /** Why an offered credential was rejected (absent when none was offered). */
  reason?: string;
}

export function looksLikePat(token: string): boolean {
  return token.startsWith("nslk_");
}

/**
 * Classify the Authorization header of an incoming request.
 *  - absent            → anonymous
 *  - Bearer nslk_...   → authenticated (opaque PAT — portal-api validates)
 *  - Bearer <JWT>      → validated locally; invalid/expired → anonymous
 *                        (portal tool calls will then get the 401 challenge)
 */
export async function authenticateHeader(
  header: string | string[] | undefined
): Promise<AuthContext> {
  if (!header) return { authenticated: false };
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^bearer\s+(\S+)$/i.exec(value.trim());
  if (!match) {
    return { authenticated: false, reason: "Malformed Authorization header" };
  }
  const token = match[1];

  if (looksLikePat(token)) {
    return { authenticated: true, token, method: "pat" };
  }

  try {
    await jwtVerify(token, jwks, {
      issuer: KEYCLOAK_ISSUER,
      // No audience restriction — see module docblock.
      algorithms: ["RS256", "RS384", "RS512", "ES256", "ES384"],
    });
    return { authenticated: true, token, method: "jwt" };
  } catch (err) {
    return {
      authenticated: false,
      reason: `Invalid or expired token: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * WWW-Authenticate challenge pointing clients at OUR protected-resource
 * metadata. `serverOrigin` is the request-derived (or MCP_RESOURCE_URL-
 * overridden) origin of this server, so the challenge chains through our own
 * well-known documents rather than jumping straight to Keycloak.
 */
export function wwwAuthenticateChallenge(serverOrigin: string): string {
  return `Bearer resource_metadata="${serverOrigin}/.well-known/oauth-protected-resource"`;
}

/**
 * The challenge ChatGPT expects in a tool error result's
 * _meta["mcp/www_authenticate"] before it shows its sign-in prompt for that
 * tool (OpenAI Apps SDK auth docs: the value must carry error and
 * error_description). Same resource metadata as the HTTP 401 challenge.
 */
export function toolSignInChallenge(serverOrigin: string): string {
  return (
    `${wwwAuthenticateChallenge(serverOrigin)}, error="insufficient_scope", ` +
    `error_description="Sign in to your NsLookup.io account to use this tool"`
  );
}

interface JsonRpcMessage {
  method?: unknown;
  params?: { name?: unknown; _meta?: unknown };
  id?: unknown;
}

function isPortalCallMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as JsonRpcMessage;
  return (
    m.method === "tools/call" &&
    typeof m.params?.name === "string" &&
    m.params.name.startsWith(PORTAL_TOOL_PREFIX)
  );
}

/**
 * Does this (single or batch) JSON-RPC body invoke a portal (`my_`) tool?
 * initialize / tools/list / public tool calls never match — those must keep
 * working anonymously.
 */
export function isPortalToolCall(body: unknown): boolean {
  if (Array.isArray(body)) return body.some(isPortalCallMessage);
  return isPortalCallMessage(body);
}

/**
 * Is this a single tools/call sent by ChatGPT? ChatGPT adds client hints such
 * as `openai/locale`, `openai/subject` or `openai/session` to params._meta of
 * every tool call. Used only to pick the error FORMAT for an anonymous my_
 * call (tool result with _meta["mcp/www_authenticate"] instead of an HTTP 401)
 * — never for authorization: either way no account data is returned.
 */
export function isChatGptToolCall(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const m = body as JsonRpcMessage;
  if (m.method !== "tools/call") return false;
  const meta = m.params?._meta;
  if (!meta || typeof meta !== "object") return false;
  return Object.keys(meta).some((key) => key.startsWith("openai/"));
}

/** Best-effort JSON-RPC id extraction for the 401 error body. */
export function extractRequestId(body: unknown): unknown {
  const first = Array.isArray(body) ? body.find(isPortalCallMessage) : body;
  if (first && typeof first === "object" && "id" in first) {
    return (first as JsonRpcMessage).id ?? null;
  }
  return null;
}
