#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.js";
import { registerPortalTools } from "./portal-tools.js";

const INSTRUCTIONS =
  "17 tools work anonymously. Tools prefixed my_ access your NsLookup.io monitoring account and require sign-in (OAuth) or an API token.";

const server = new McpServer(
  {
    name: "nslookup",
    version: "1.7.1",
    description:
      "DNS and domain intelligence tools powered by nslookup.io. Look up any of 52 DNS record types, check DNS propagation across about 30 public resolvers worldwide, inspect SSL/TLS certificates, check BIMI/VMC and email security (SPF, DKIM, DMARC), run DNS health audits and web security scans (headers, cookies, TLS, exposed files), and test website availability from 7 locations worldwide (Amsterdam, Sydney, London, Frankfurt, Delhi, Warsaw, South Carolina). Public checks need no sign-in; my_* tools read your own NsLookup.io monitoring account after sign-in. Every tool only reads.",
  },
  { instructions: INSTRUCTIONS }
);

registerTools(server);
// stdio has no OAuth flow — portal tools authenticate via NSLOOKUP_API_TOKEN
// (an `nslk_...` personal access token or a raw Keycloak access token).
registerPortalTools(server, {
  getToken: () => process.env.NSLOOKUP_API_TOKEN || undefined,
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
