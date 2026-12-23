#!/usr/bin/env node
/**
 * Smoke test for the OAuth resource-server plumbing + DCR shim + portal (my_)
 * tools.
 *
 * Spins the built HTTP server (dist/http.js) on a random port and asserts:
 *  (a) anonymous tools/list returns all 23 tools, my_ ones carrying the
 *      sign-in note in their descriptions;
 *  (b) a portal tool call without credentials → HTTP 401 + WWW-Authenticate
 *      challenge (and the same with an invalid JWT), while tools/list stays
 *      anonymous-accessible with a garbage token;
 *  (c) both well-known protected-resource metadata routes serve the RFC 9728
 *      document with authorization_servers pointing at OUR origin;
 *  (d) the self-issued authorization-server metadata: issuer == our origin,
 *      registration_endpoint == our-origin/register, and real Keycloak
 *      auth/token endpoints;
 *  (e) the DCR shim (POST /register) returns 201 with the fixed public
 *      Keycloak client_id;
 *  (f) a public tool (rdap_lookup 8.8.8.8) still works anonymously (live call);
 *  (g) every tool carries a title, explicit read-only annotations and a
 *      securitySchemes hint (noauth for public tools, oauth2 for my_ tools);
 *  (h) /.well-known/openai-apps-challenge serves OPENAI_APPS_CHALLENGE as
 *      plain text; a ChatGPT-style anonymous my_ call gets an isError tool
 *      result with _meta["mcp/www_authenticate"] instead of the HTTP 401.
 *  (i) the metadata served at Keycloak's RFC 8414 path-insertion URL carries
 *      Keycloak's issuer, OUR /register and Keycloak's iss support (live
 *      Keycloak endpoints);
 *  (j) with OAUTH_ISSUER=keycloak (second server, "Keycloak" = itself), the MCP
 *      SDK client's own discovery chain lands on that document, the issuer
 *      equals the authorization server named in protected-resource metadata,
 *      and registration returns the fixed client.
 *
 * MCP_RESOURCE_URL is deliberately left UNSET so the server derives its origin
 * from the request (http://127.0.0.1:PORT), which is what these checks expect.
 *
 * Usage: npm run build && node scripts/smoke-auth.mjs
 */

import { spawn } from "node:child_process";
import {
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  registerClient,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3100 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, detail = "") {
  const status = cond ? "PASS" : "FAIL";
  if (!cond) failures++;
  console.log(`  [${status}] ${name}${cond ? "" : detail ? ` — ${detail}` : ""}`);
}

/** POST a JSON-RPC message to /mcp; returns {status, headers, body, rpc}. */
async function rpc(message, headers = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
  });
  const text = await res.text();
  let parsed = null;
  const ct = res.headers.get("content-type") || "";
  try {
    if (ct.includes("text/event-stream")) {
      const dataLine = text
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .pop();
      if (dataLine) parsed = JSON.parse(dataLine.slice(6));
    } else if (text) {
      parsed = JSON.parse(text);
    }
  } catch {
    /* leave parsed null */
  }
  return { status: res.status, headers: res.headers, rpc: parsed, text };
}

const toolsList = (headers = {}) =>
  rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, headers);

const toolCall = (name, args = {}, headers = {}) =>
  rpc(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
    headers
  );

async function waitForHealth(proc, base = BASE) {
  for (let i = 0; i < 50; i++) {
    if (proc.exitCode !== null) throw new Error("server exited early");
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not become healthy");
}

const CHALLENGE_TOKEN = "smoke-openai-apps-challenge-token";
const childEnv = {
  ...process.env,
  PORT: String(PORT),
  OPENAI_APPS_CHALLENGE: CHALLENGE_TOKEN,
};
delete childEnv.MCP_RESOURCE_URL; // force request-derived origin (127.0.0.1:PORT)
const server = spawn("node", [path.join(root, "dist/http.js")], {
  env: childEnv,
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

try {
  await waitForHealth(server);
  console.log(`Server up on :${PORT}\n`);

  // (c) well-known protected-resource metadata — both paths
  console.log("(c) protected-resource metadata");
  for (const suffix of ["", "/mcp"]) {
    const res = await fetch(`${BASE}/.well-known/oauth-protected-resource${suffix}`);
    const meta = res.ok ? await res.json() : {};
    check(`GET well-known${suffix || " (bare)"} → 200`, res.status === 200);
    check(
      `  shape${suffix}`,
      meta.resource === `${BASE}${suffix}` &&
        Array.isArray(meta.authorization_servers) &&
        meta.authorization_servers[0] === BASE &&
        Array.isArray(meta.scopes_supported) &&
        Array.isArray(meta.bearer_methods_supported) &&
        meta.bearer_methods_supported.includes("header"),
      JSON.stringify(meta)
    );
  }

  // (d) self-issued authorization-server metadata + DCR shim
  console.log("(d) authorization-server metadata (self-issued)");
  const asRes = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
  const as = asRes.ok ? await asRes.json() : {};
  check("GET oauth-authorization-server → 200", asRes.status === 200);
  check("issuer == our origin", as.issuer === BASE, `issuer=${as.issuer}`);
  check(
    "registration_endpoint == origin/register",
    as.registration_endpoint === `${BASE}/register`,
    `got ${as.registration_endpoint}`
  );
  check(
    "real Keycloak auth/token endpoints",
    typeof as.authorization_endpoint === "string" &&
      as.authorization_endpoint.includes("/realms/") &&
      as.authorization_endpoint.includes("/protocol/openid-connect/") &&
      typeof as.token_endpoint === "string" &&
      as.token_endpoint.includes("/protocol/openid-connect/"),
    `auth=${as.authorization_endpoint} token=${as.token_endpoint}`
  );
  check(
    "PKCE S256 + none auth + code flow advertised",
    as.token_endpoint_auth_methods_supported?.includes("none") &&
      as.code_challenge_methods_supported?.includes("S256") &&
      as.response_types_supported?.includes("code"),
    JSON.stringify(as)
  );

  console.log("(e) DCR shim");
  for (const regPath of ["/register", "/oauth/register"]) {
    const reg = await fetch(`${BASE}${regPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "smoke-client",
        redirect_uris: ["https://client.example/oauth/callback"],
      }),
    });
    const regBody = reg.ok || reg.status === 201 ? await reg.json() : {};
    check(
      `POST ${regPath} → 201 client_id=nslookup-io-mcp`,
      reg.status === 201 &&
        regBody.client_id === "nslookup-io-mcp" &&
        regBody.token_endpoint_auth_method === "none" &&
        Array.isArray(regBody.redirect_uris) &&
        regBody.redirect_uris[0] === "https://claude.ai/api/mcp/auth_callback",
      `status ${reg.status}: ${JSON.stringify(regBody)}`
    );
  }

  // (a) anonymous tools/list
  console.log("(a) anonymous tools/list");
  const list = await toolsList();
  const tools = list.rpc?.result?.tools ?? [];
  check("HTTP 200", list.status === 200, `got ${list.status}`);
  check(`23 tools listed`, tools.length === 23, `got ${tools.length}`);
  const myTools = tools.filter((t) => t.name.startsWith("my_"));
  check("6 my_ tools", myTools.length === 6, `got ${myTools.length}`);
  check(
    "my_ descriptions carry sign-in note",
    myTools.length > 0 &&
      myTools.every((t) =>
        t.description.endsWith(
          "Requires sign-in to your NsLookup.io account (or an API token)."
        )
      )
  );

  // (g) tool annotations + security schemes (OpenAI plugin directory)
  console.log("(g) annotations + securitySchemes");
  const badAnnotations = tools.filter(
    (t) =>
      t.annotations?.readOnlyHint !== true ||
      t.annotations?.destructiveHint !== false ||
      typeof t.annotations?.openWorldHint !== "boolean" ||
      typeof t.title !== "string"
  );
  check(
    "every tool: title + readOnly, non-destructive, explicit openWorld",
    tools.length === 23 && badAnnotations.length === 0,
    badAnnotations.map((t) => t.name).join(", ")
  );
  const schemeTypes = (t) =>
    (t._meta?.securitySchemes ?? []).map((s) => s.type).join(",");
  check(
    "my_ tools: securitySchemes oauth2",
    myTools.length === 6 && myTools.every((t) => schemeTypes(t) === "oauth2"),
    myTools.map((t) => `${t.name}=${schemeTypes(t)}`).join(" ")
  );
  const publicTools = tools.filter((t) => !t.name.startsWith("my_"));
  check(
    "public tools: securitySchemes noauth",
    publicTools.length === 17 &&
      publicTools.every((t) => schemeTypes(t) === "noauth"),
    publicTools.map((t) => `${t.name}=${schemeTypes(t)}`).join(" ")
  );
  check(
    "openWorldHint false only for status_page + my_ tools",
    tools.every(
      (t) =>
        t.annotations?.openWorldHint ===
        !(t.name.startsWith("my_") || t.name === "status_page")
    )
  );

  // (h) OpenAI domain challenge
  console.log("(h) openai-apps-challenge");
  const ch = await fetch(`${BASE}/.well-known/openai-apps-challenge`);
  const chBody = await ch.text();
  check(
    "GET /.well-known/openai-apps-challenge → exact token, text/plain",
    ch.status === 200 &&
      chBody === CHALLENGE_TOKEN &&
      (ch.headers.get("content-type") || "").startsWith("text/plain"),
    `status ${ch.status} ct=${ch.headers.get("content-type")} body=${chBody}`
  );

  // (b) portal tool call without auth → 401 challenge
  console.log("(b) auth challenge");
  const denied = await toolCall("my_overview");
  check("HTTP 401", denied.status === 401, `got ${denied.status}`);
  const www = denied.headers.get("www-authenticate") || "";
  check(
    "WWW-Authenticate → resource metadata",
    www.startsWith("Bearer") &&
      www.includes('resource_metadata="') &&
      www.includes("/.well-known/oauth-protected-resource"),
    www
  );
  check(
    "JSON-RPC error body",
    denied.rpc?.jsonrpc === "2.0" &&
      typeof denied.rpc?.error?.message === "string" &&
      denied.rpc.error.message.toLowerCase().includes("sign in"),
    denied.text.slice(0, 200)
  );

  // ChatGPT (openai/* hints in params._meta) gets a tool error result with
  // _meta["mcp/www_authenticate"] instead of the HTTP 401.
  const chatGptCall = (headers = {}) =>
    rpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "my_overview",
          arguments: {},
          _meta: { "openai/locale": "de-DE", "openai/subject": "smoke" },
        },
      },
      headers
    );
  const gpt = await chatGptCall();
  const gptResult = gpt.rpc?.result;
  const gptChallenge = gptResult?._meta?.["mcp/www_authenticate"]?.[0] ?? "";
  check(
    "ChatGPT anonymous my_ call → 200 + isError tool result",
    gpt.status === 200 && gptResult?.isError === true,
    `status ${gpt.status}: ${gpt.text.slice(0, 200)}`
  );
  check(
    "  _meta mcp/www_authenticate → resource metadata + error + description",
    gptChallenge.startsWith("Bearer ") &&
      gptChallenge.includes(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`) &&
      gptChallenge.includes('error="') &&
      gptChallenge.includes('error_description="'),
    gptChallenge
  );

  const badJwt = "eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjp0cnVlfQ.c2ln";
  const gptBadJwt = await chatGptCall({ Authorization: `Bearer ${badJwt}` });
  check(
    "ChatGPT my_ call with rejected token → HTTP 401",
    gptBadJwt.status === 401,
    `got ${gptBadJwt.status}`
  );

  const deniedJwt = await toolCall(
    "my_overview",
    {},
    { Authorization: `Bearer ${badJwt}` }
  );
  check("invalid JWT on my_ call → 401", deniedJwt.status === 401, `got ${deniedJwt.status}`);

  const listBadJwt = await toolsList({ Authorization: `Bearer ${badJwt}` });
  check(
    "invalid JWT still anonymous for tools/list",
    listBadJwt.status === 200 &&
      (listBadJwt.rpc?.result?.tools ?? []).length === 23,
    `got ${listBadJwt.status}`
  );

  // PAT pass-through: nslk_ credential must NOT be challenged at the MCP
  // layer (portal-api validates it — a fake one fails upstream instead).
  const pat = await toolCall("my_overview", {}, { Authorization: "Bearer nslk_smoketest" });
  check(
    "nslk_ PAT passes the MCP gate (no 401 challenge)",
    pat.status === 200,
    `got ${pat.status}`
  );

  // (i) metadata under Keycloak's issuer (served in every mode)
  console.log("(i) authorization-server metadata under Keycloak's issuer");
  const KC_ISSUER = "https://auth.nslookup.io/realms/nslookup-io";
  const kcRes = await fetch(
    `${BASE}/.well-known/oauth-authorization-server/realms/nslookup-io`
  );
  const kcAs = kcRes.ok ? await kcRes.json() : {};
  check("GET path-insertion metadata → 200", kcRes.status === 200, `got ${kcRes.status}`);
  check("issuer == Keycloak issuer", kcAs.issuer === KC_ISSUER, `issuer=${kcAs.issuer}`);
  check(
    "registration_endpoint == our /register",
    kcAs.registration_endpoint === `${BASE}/register`,
    kcAs.registration_endpoint
  );
  check(
    "auth/token endpoints on Keycloak",
    typeof kcAs.authorization_endpoint === "string" &&
      kcAs.authorization_endpoint.startsWith(`${KC_ISSUER}/`) &&
      typeof kcAs.token_endpoint === "string" &&
      kcAs.token_endpoint.startsWith(`${KC_ISSUER}/`),
    `${kcAs.authorization_endpoint} ${kcAs.token_endpoint}`
  );
  check(
    "advertises iss in authorization responses (Keycloak does)",
    kcAs.authorization_response_iss_parameter_supported === true,
    JSON.stringify(kcAs)
  );

  // (f) public tool still callable anonymously (live upstream call)
  console.log("(f) public tool anonymous (live)");
  const pub = await toolCall("rdap_lookup", { query: "8.8.8.8" });
  const pubText = pub.rpc?.result?.content?.[0]?.text ?? "";
  check(
    "rdap_lookup 8.8.8.8 works",
    pub.status === 200 && !pub.rpc?.result?.isError && pubText.includes("8.8.8"),
    `status ${pub.status}: ${pubText.slice(0, 120)}`
  );
} catch (err) {
  failures++;
  console.error("Smoke run error:", err);
} finally {
  server.kill("SIGINT");
}

// (j) OAUTH_ISSUER=keycloak, end to end with the MCP SDK's client discovery.
// The second server plays Keycloak's host too (KEYCLOAK_ISSUER points at it),
// the way prod routes auth.nslookup.io/.well-known/... to the MCP server.
{
  const PORT2 = PORT + 1;
  const BASE2 = `http://127.0.0.1:${PORT2}`;
  const issuer2 = `${BASE2}/realms/nslookup-io`;
  const env2 = {
    ...process.env,
    PORT: String(PORT2),
    OAUTH_ISSUER: "keycloak",
    KEYCLOAK_ISSUER: issuer2,
  };
  delete env2.MCP_RESOURCE_URL;
  delete env2.KEYCLOAK_REALM_URL;
  const server2 = spawn("node", [path.join(root, "dist/http.js")], {
    env: env2,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForHealth(server2, BASE2);
    console.log(`\n(j) OAUTH_ISSUER=keycloak — MCP SDK discovery (server on :${PORT2})`);
    const prm = await discoverOAuthProtectedResourceMetadata(new URL(`${BASE2}/mcp`));
    const asUrl = prm.authorization_servers?.[0];
    check("protected-resource names Keycloak's issuer", asUrl === issuer2, String(asUrl));
    const meta = await discoverAuthorizationServerMetadata(new URL(asUrl));
    check("SDK found authorization-server metadata", !!meta);
    check(
      "issuer equals the authorization server it was discovered from",
      meta?.issuer === asUrl,
      `issuer=${meta?.issuer}`
    );
    check(
      "registration_endpoint is the MCP server's /register",
      meta?.registration_endpoint === `${BASE2}/register`,
      meta?.registration_endpoint
    );
    const client = await registerClient(asUrl, {
      metadata: meta,
      clientMetadata: {
        redirect_uris: ["https://client.example/oauth/callback"],
        client_name: "smoke",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
    check(
      "SDK registration returns the fixed client",
      client.client_id === "nslookup-io-mcp",
      client.client_id
    );
    // The self-issued document keeps working for clients that cached it.
    const selfRes = await fetch(`${BASE2}/.well-known/oauth-authorization-server`);
    const selfAs = selfRes.ok ? await selfRes.json() : {};
    check("self-issued document still served", selfAs.issuer === BASE2, selfAs.issuer);
  } catch (err) {
    failures++;
    console.error("Smoke (j) error:", err);
  } finally {
    server2.kill("SIGINT");
  }
}

console.log(failures === 0 ? "\nAll smoke checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
