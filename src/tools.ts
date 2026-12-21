import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiGet, apiPost } from "./api.js";
import { PUBLIC_TOOL_META, readOnlyAnnotations } from "./tool-meta.js";

const DNS_RECORD_TYPES = [
  "A",
  "AAAA",
  "AFSDB",
  "APL",
  "AXFR",
  "CAA",
  "CDNSKEY",
  "CDS",
  "CERT",
  "CNAME",
  "CSYNC",
  "DHCID",
  "DLV",
  "DNAME",
  "DNSKEY",
  "DS",
  "EUI48",
  "EUI64",
  "HINFO",
  "HIP",
  "HTTPS",
  "IPSECKEY",
  "IXFR",
  "KEY",
  "KX",
  "LOC",
  "MX",
  "NAPTR",
  "NS",
  "NSEC",
  "NSEC3",
  "NSEC3PARAM",
  "NXT",
  "OPENPGPKEY",
  "OPT",
  "PTR",
  "RP",
  "RRSIG",
  "SIG",
  "SMIMEA",
  "SOA",
  "SPF",
  "SRV",
  "SSHFP",
  "SVCB",
  "TA",
  "TKEY",
  "TLSA",
  "TSIG",
  "TXT",
  "URI",
  "ZONEMD",
] as const;

/** The record types the propagation checker accepts (backend allow-list). */
const PROPAGATION_RECORD_TYPES = [
  "A",
  "AAAA",
  "NS",
  "MX",
  "TXT",
  "CNAME",
  "SOA",
  "PTR",
  "CAA",
  "SRV",
  "DNSKEY",
  "DS",
  "NSEC",
  "NSEC3",
  "NSEC3PARAM",
  "RRSIG",
  "TLSA",
  "SSHFP",
  "NAPTR",
  "HINFO",
  "RP",
  "LOC",
] as const;

const DNS_SERVERS = [
  "cloudflare",
  "cloudflare2",
  "google",
  "quad9",
  "opendns",
  "authoritative",
  "southafrica",
  "australia",
  "india",
  "thenetherlands",
  "canada",
  "usa",
  "brazil",
  "ukraine",
  "russia",
] as const;

function formatJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

/**
 * Trim the (large) public status page payload down to the useful summary:
 * page identity, overall status, per-component status, and active incidents.
 * Per-day history bars and per-location breakdowns are dropped.
 */
function summarizeStatusPage(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const page = data as Record<string, unknown>;
  if (!Array.isArray(page.components)) return data;

  const components = (page.components as Array<Record<string, unknown>>).map(
    (c) => ({
      name: c.name,
      status: c.status,
      uptimePercentage: c.uptimePercentage,
      avgResponseMs: c.avgResponseMs,
      group: c.group,
      isExternal: c.isExternal,
    })
  );

  const incidents = Array.isArray(page.incidents)
    ? (page.incidents as Array<Record<string, unknown>>)
    : [];
  const activeIncidents = incidents
    .filter((i) => i.status !== "resolved" && !i.resolvedAt)
    .map((i) => ({
      title: i.title,
      status: i.status,
      impact: i.impact,
      isMaintenance: i.isMaintenance,
      startedAt: i.startedAt,
      affectedComponents: i.affectedComponents,
    }));

  return {
    name: page.name,
    description: page.description,
    verifiedDomain: page.verifiedDomain,
    overallStatus: page.overallStatus,
    statusMessage: page.statusMessage,
    overallUptimePercentage: page.overallUptimePercentage,
    components,
    activeIncidents,
    recentResolvedIncidents: incidents.length - activeIncidents.length,
    lastUpdated: page.lastUpdated,
  };
}

export function registerTools(server: McpServer): void {
  // Tool 1: DNS Lookup — get common records (A, AAAA, NS, MX, TXT, CNAME, SOA)
  server.registerTool(
    "dns_lookup",
    {
      title: "DNS lookup",
      description:
        "Look up the common DNS records (A, AAAA, NS, MX, TXT, CNAME, SOA) of a domain, as answered by one DNS server (Cloudflare unless you pick another).",
      inputSchema: {
        domain: z.string().describe("Domain name to look up (e.g. example.com)"),
        server: z
          .enum(DNS_SERVERS)
          .optional()
          .describe(
            "DNS server to query. Default: cloudflare. 'authoritative' asks one of the domain's own name servers; a country name (e.g. 'india') uses a public resolver in that country."
          ),
      },
      annotations: readOnlyAnnotations("DNS lookup", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain, server: dnsServer }) => {
      try {
        const params: Record<string, string> = { domain };
        if (dnsServer) params.server = dnsServer;

        const result = await apiGet("/v1/records", params);
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 2: DNS Record — get a specific record type
  server.registerTool(
    "dns_record",
    {
      title: "DNS record lookup",
      description:
        "Look up one DNS record type for a domain. Supports 52 record types, including A, AAAA, MX, TXT, CNAME, SOA, PTR, CAA, SRV, DNSKEY, DS, TLSA, HTTPS and SPF. For PTR, pass an IP address.",
      inputSchema: {
        domain: z
          .string()
          .describe(
            "Domain name (or IP address for PTR lookups) to query (e.g. example.com)"
          ),
        type: z.enum(DNS_RECORD_TYPES).describe("DNS record type (e.g. A, MX, TXT, CNAME, SPF, HTTPS, DNSKEY)"),
        server: z
          .enum(DNS_SERVERS)
          .optional()
          .describe(
            "DNS server to query. Default: cloudflare. 'authoritative' asks one of the domain's own name servers; a country name (e.g. 'india') uses a public resolver in that country."
          ),
      },
      annotations: readOnlyAnnotations("DNS record lookup", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain, type, server: dnsServer }) => {
      try {
        const params: Record<string, string> = { domain, type };
        if (dnsServer) params.server = dnsServer;

        const result = await apiGet("/v1/records/other", params);
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 3: DNS Propagation — check propagation across global servers
  server.registerTool(
    "dns_propagation",
    {
      title: "DNS propagation check",
      description:
        "Check whether a DNS record has propagated worldwide: queries about 30 public resolvers (Cloudflare, Google, Quad9, OpenDNS, Level3, Verisign and resolvers in 16 countries) plus the domain's authoritative name servers, and returns each answer so you can see where a change has arrived. Supports 22 record types.",
      inputSchema: {
        domain: z.string().describe("Domain name to check propagation for (e.g. example.com)"),
        recordType: z
          .enum(PROPAGATION_RECORD_TYPES)
          .describe("DNS record type to check (e.g. A, AAAA, MX, NS, TXT, CNAME)"),
      },
      annotations: readOnlyAnnotations("DNS propagation check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain, recordType }) => {
      try {
        const result = await apiPost(
          "/v1/propagation",
          { domain, recordType },
          { timeout: 45000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 4: Webservers — get IP addresses (A + AAAA) for a domain
  server.registerTool(
    "webservers",
    {
      title: "Domain IP addresses",
      description:
        "Get the IP addresses (both IPv4 and IPv6) for a domain by looking up A and AAAA records. Also returns the punycode and unicode domain representations.",
      inputSchema: {
        domain: z.string().describe("Domain name to look up IP addresses for (e.g. example.com)"),
      },
      annotations: readOnlyAnnotations("Domain IP addresses", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost("/v1/records/webservers", { domain });
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 5: SSL Certificate Check — check SSL/TLS certificate for a domain
  server.registerTool(
    "ssl_certificate",
    {
      title: "SSL/TLS certificate check",
      description:
        "Check the SSL/TLS certificate a domain serves on port 443 (connects to the domain once). Returns issuer, subject, validity dates and days until expiry, whether the chain is trusted (standard CA trust store; no revocation check), SAN domains, SHA-1 fingerprint, TLS protocol version and cipher key size.",
      inputSchema: {
        domain: z.string().describe("Domain name to check SSL certificate for (e.g. github.com)"),
      },
      annotations: readOnlyAnnotations("SSL/TLS certificate check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost(
          "/v1/certificates/check",
          { domain },
          { prefix: "/portal-api", timeout: 15000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 6: BIMI/VMC Check — check BIMI record and VMC certificate for a domain
  server.registerTool(
    "bimi_vmc",
    {
      title: "BIMI and VMC check",
      description:
        "Check a domain's BIMI (Brand Indicators for Message Identification) record and, if it points to a VMC (Verified Mark Certificate), download that certificate and read its issuer, validity dates and trademark details. Returns the logo URL but does not download the logo, and does not verify the certificate chain.",
      inputSchema: {
        domain: z.string().describe("Domain name to check BIMI/VMC for (e.g. google.com)"),
      },
      annotations: readOnlyAnnotations("BIMI and VMC check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost(
          "/v1/vmc/check",
          { domain },
          { prefix: "/portal-api", timeout: 15000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 7: Security Scan — scan a domain for DNS and web security issues
  server.registerTool(
    "security_scan",
    {
      title: "Domain security scan",
      description:
        "Run an active web security scan (Nikto) against https://<domain> on port 443: security headers, cookie flags, TLS and HTTP settings, outdated server software and commonly exposed files. Sends many HTTP requests to the site for up to 30 seconds, so only scan sites you are allowed to test. Does not check DNS or email authentication (use domain_scanner for SPF, DKIM and DMARC). Results may be cached for up to 6 hours. Each finding has a severity: critical, high, medium, low or info.",
      inputSchema: {
        domain: z.string().describe("Domain name to security scan (e.g. example.com)"),
      },
      annotations: readOnlyAnnotations("Domain security scan", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost(
          "/v1/security-scan",
          { domain },
          { prefix: "/scanner-api", timeout: 60000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 8: Uptime Check — perform a one-time HTTP availability check
  server.registerTool(
    "uptime_check",
    {
      title: "Uptime check",
      description:
        "Check once whether a URL is up: one HTTP GET from our server, following up to 5 redirects. Returns up or down (up = HTTP status 200-399), the HTTP status code and the response time in milliseconds. Public internet addresses only. For checks from several locations, use uptime_check_multi.",
      inputSchema: {
        url: z.string().describe("Full URL to check (e.g. https://github.com)"),
        timeout: z
          .number()
          .optional()
          .describe("Timeout in milliseconds (default and maximum: 30000, minimum: 1000)"),
      },
      annotations: readOnlyAnnotations("Uptime check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ url, timeout: checkTimeout }) => {
      try {
        const body: Record<string, unknown> = { url };
        if (checkTimeout) body.timeout = checkTimeout;

        const result = await apiPost(
          "/v1/uptime/check",
          body,
          { prefix: "/portal-api", timeout: 30000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 9: Multi-Location Uptime Check — check from 7 global locations
  server.registerTool(
    "uptime_check_multi",
    {
      title: "Multi-location uptime check",
      description:
        "Check whether a URL is up from 7 locations at the same time: Amsterdam, Sydney, London, Frankfurt, Delhi, Warsaw and South Carolina. Returns the status, HTTP status code and response time per location; a location that cannot run the check returns status 'error'. Public internet addresses only.",
      inputSchema: {
        url: z.string().describe("Full URL to check (e.g. https://github.com)"),
        timeout: z
          .number()
          .optional()
          .describe("Timeout in milliseconds per location (default and maximum: 30000, minimum: 1000)"),
      },
      annotations: readOnlyAnnotations("Multi-location uptime check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ url, timeout: checkTimeout }) => {
      try {
        const body: Record<string, unknown> = { url };
        if (checkTimeout) body.timeout = checkTimeout;

        const result = await apiPost(
          "/v1/uptime/check-multi",
          body,
          { prefix: "/portal-api", timeout: 60000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 10: DNS Health Report
  server.registerTool(
    "dns_health",
    {
      title: "DNS health report",
      description:
        "Run a DNS health audit on a domain: up to 39 checks in 7 categories. DNSSEC (DNSKEY and DS presence, algorithms; signatures are not validated), MX and email (PTR, MTA-STS, redundancy), DNS hygiene (SPF conflicts, wildcards, apex CNAME), TTL and SOA settings, name server setup (diversity, lame delegation), CAA, and operational basics (security.txt, a mail route for abuse@). Fetches the domain's security.txt and MTA-STS policy over HTTPS. Returns a severity-weighted overall score (0-100) and a score per category.",
      inputSchema: {
        domain: z.string().describe("Domain name to check DNS health for (e.g. example.com)"),
      },
      annotations: readOnlyAnnotations("DNS health report", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiGet(
          `/v1/dns-health/${encodeURIComponent(domain)}`,
          {},
          { prefix: "/api", timeout: 30000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 11: GEO Checker (Generative Engine Optimization)
  server.registerTool(
    "geo_checker",
    {
      title: "GEO (AI search readiness) check",
      description:
        "Check a domain's GEO (Generative Engine Optimization) score: how ready the site is for AI search engines such as ChatGPT, Gemini and Perplexity. Fetches the site's homepage, robots.txt, llms.txt and sitemap.xml. Returns three scores (Technical, Entity and Answer readiness), whether robots.txt blocks 8 known AI crawlers, the structured data found, and prioritized recommendations.",
      inputSchema: {
        domain: z.string().describe("Domain name to check GEO score for (e.g. github.com)"),
      },
      annotations: readOnlyAnnotations("GEO (AI search readiness) check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost(
          "/v1/geo/check",
          { domain },
          { prefix: "/portal-api", timeout: 15000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 12: RDAP Lookup — registration data for an IP, ASN, or domain
  server.registerTool(
    "rdap_lookup",
    {
      title: "RDAP registration lookup",
      description:
        "Look up registration data (RDAP — the successor to WHOIS) for an IP address, AS number, or domain name. The query type is detected automatically. Returns the owning organization, network range/CIDR, RIR (ARIN, RIPE, APNIC, LACNIC, AFRINIC), country, status, registration/last-changed dates, nameservers, and abuse/registrant contacts where the registry publishes them, plus the raw RDAP JSON. The query is sent to the public RDAP registries; answers may be cached for up to 6 hours.",
      inputSchema: {
        query: z
          .string()
          .describe(
            "What to look up: an IPv4/IPv6 address (e.g. 8.8.8.8), an AS number (e.g. AS13335 or 13335), or a domain name (e.g. example.com)"
          ),
      },
      annotations: readOnlyAnnotations("RDAP registration lookup", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ query }) => {
      try {
        const result = await apiGet(
          "/v1/rdap/lookup",
          { q: query },
          { timeout: 20000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 13: Hosting Report — who hosts a website
  server.registerTool(
    "hosting_report",
    {
      title: "Hosting report",
      description:
        "Find out who hosts a website. Returns the hosting provider, IP/ASN/network owner, server location, DNS/nameserver provider, CDN or proxy detection (Cloudflare, Fastly, etc.), SSL certificate issuer, and mail servers/provider for a domain in one combined report. Opens one TLS connection to the domain to read its certificate issuer.",
      inputSchema: {
        domain: z
          .string()
          .describe(
            "Domain or URL to build a hosting report for (e.g. github.com). URLs are normalized to a bare hostname."
          ),
      },
      annotations: readOnlyAnnotations("Hosting report", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiGet(
          "/v1/hosting-report",
          { domain },
          { timeout: 30000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 14: Domain Scanner — email security posture scan
  server.registerTool(
    "domain_scanner",
    {
      title: "Email security scan",
      description:
        "Scan a domain's email security posture: SPF, DKIM, DMARC, and BIMI configuration. Returns per-indicator scores and detected issues so you can see how well the domain is protected against spoofing and phishing.",
      inputSchema: {
        domain: z.string().describe("Domain name to scan (e.g. example.com)"),
      },
      annotations: readOnlyAnnotations("Email security scan", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiGet(
          "/v1/domain-scanner",
          { domain },
          { timeout: 30000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 15: DNS Change Review — deterministic DNS-change linter
  server.registerTool(
    "dns_change_review",
    {
      title: "DNS change review",
      description:
        "Review proposed DNS changes BEFORE applying them. Compares a domain's current public DNS with a proposed future state, returns a diff, deterministic rule-based findings (SPF/DMARC/MX/CAA/DNSSEC pitfalls, dangling records, mail breakage, etc.) with suggested fixes, and an overall 0-100 risk score. Connects once to the domain over HTTPS (port 443) to identify its current certificate authority. Stateless: nothing is stored.",
      inputSchema: {
        domain: z
          .string()
          .describe(
            "Domain whose current public DNS will be compared against the proposed records (e.g. example.com)"
          ),
        records: z
          .union([
            z
              .string()
              .describe(
                "Proposed DNS records as BIND zone-file text, e.g. 'example.com. 300 IN MX 10 mail.example.com.'"
              ),
            z
              .array(
                z.object({
                  type: z
                    .string()
                    .describe("Record type, e.g. A, AAAA, MX, TXT, CNAME, NS, CAA"),
                  name: z
                    .string()
                    .optional()
                    .describe(
                      "Record name — subdomain, FQDN, or '@' for the apex (default: '@')"
                    ),
                  value: z
                    .string()
                    .describe(
                      "Record value, e.g. '93.184.216.34' or 'v=spf1 include:_spf.google.com ~all'"
                    ),
                  ttl: z.number().optional().describe("TTL in seconds"),
                  priority: z
                    .number()
                    .optional()
                    .describe("Priority (MX/SRV records)"),
                })
              )
              .describe("Proposed DNS records as a structured array"),
          ])
          .describe(
            "The proposed (future) DNS state: either BIND zone-file text or an array of {type, name?, value, ttl?, priority?} records. This is the COMPLETE desired state for the zone — records present now but omitted here are treated as deletions."
          ),
        server: z
          .enum(DNS_SERVERS)
          .optional()
          .describe(
            "DNS server to use when fetching the current records. Default: cloudflare."
          ),
      },
      annotations: readOnlyAnnotations("DNS change review", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain, records, server: dnsServer }) => {
      try {
        const body: Record<string, unknown> = { domain };
        if (typeof records === "string") {
          body.proposed = records;
          body.format = "auto";
        } else {
          body.proposed = JSON.stringify(records);
          body.format = "json";
        }
        if (dnsServer) body.server = dnsServer;

        const result = await apiPost("/v1/dns-change-review", body, {
          timeout: 45000,
        });
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 16: BIMI Check — BIMI DNS record only (no VMC certificate fetch)
  server.registerTool(
    "bimi_check",
    {
      title: "BIMI record check",
      description:
        "Check only the BIMI (Brand Indicators for Message Identification) DNS record of a domain. Faster than bimi_vmc because it does not download the VMC certificate. Returns the record at default._bimi.<domain>, the logo URL and the authority (VMC) URL if declared.",
      inputSchema: {
        domain: z.string().describe("Domain name to check the BIMI record for (e.g. easydmarc.com)"),
      },
      annotations: readOnlyAnnotations("BIMI record check", true),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ domain }) => {
      try {
        const result = await apiPost(
          "/v1/vmc/check-bimi",
          { domain },
          { prefix: "/portal-api", timeout: 15000 }
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Tool 17: Status Page — read a public status page
  server.registerTool(
    "status_page",
    {
      title: "Public status page",
      description:
        "Read a public status page hosted on nslookup.io status pages. Returns the page name, overall status, per-component status and uptime, and active incidents/maintenance. Look up by slug (pages served at hosted.nslookup.io/<slug>) or by the custom domain the page is served on. Provide exactly one of slug or domain. Only published, public pages can be read; password-protected pages return an error.",
      inputSchema: {
        slug: z
          .string()
          .optional()
          .describe("Status page slug (e.g. 'nslookup-io' for hosted.nslookup.io/nslookup-io)"),
        domain: z
          .string()
          .optional()
          .describe("Custom domain the status page is served on (e.g. status.acme.com)"),
      },
      annotations: readOnlyAnnotations("Public status page", false),
      _meta: PUBLIC_TOOL_META,
    },
    async ({ slug, domain }) => {
      try {
        if ((slug ? 1 : 0) + (domain ? 1 : 0) !== 1) {
          throw new Error("Provide exactly one of 'slug' or 'domain'.");
        }

        const result = slug
          ? await apiGet(
              `/v1/status-pages/public/${encodeURIComponent(slug)}`,
              {},
              { prefix: "/portal-api", timeout: 15000 }
            )
          : await apiGet(
              "/v1/status-pages/public/by-domain",
              { domain: domain as string },
              { prefix: "/portal-api", timeout: 15000 }
            );
        return {
          content: [{ type: "text", text: formatJson(summarizeStatusPage(result)) }],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
