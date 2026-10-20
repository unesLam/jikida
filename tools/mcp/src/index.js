#!/usr/bin/env node

/**
 * @jikida/mcp — Jikida MCP server for AI assistants.
 *
 * Exposes Jikida's audit + protect tools to any MCP-speaking assistant
 * (Claude Code, Cursor, Windsurf, VS Code, codex). All tools call the Jikida
 * API at https://mcp.jikida.io with an API key from env JIKIDA_TOKEN.
 *
 * Install (per-project):    npx -y @jikida/mcp
 * Install (global):         npm i -g @jikida/mcp
 *
 * Wire into ~/.claude/mcp.json:
 *   { "mcpServers": { "jikida": { "command": "npx", "args": ["-y", "@jikida/mcp"],
 *     "env": { "JIKIDA_TOKEN": "df_live_..." } } } }
 *
 * Don't have a token yet? You don't need to fetch one manually. The FIRST time
 * you call a tool that needs an account (or when a token expires → 401), the
 * server opens the Jikida sign-in page in your browser: log in (or create an
 * account + add a site), click Authorize, then re-run the tool — the token is
 * saved automatically. No API key to copy-paste. Set JIKIDA_NO_BROWSER=1 for
 * headless/remote editors (it then just prints the URL to open by hand).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const API_BASE = process.env.JIKIDA_API || 'https://mcp.jikida.io';
const API_PATH = process.env.JIKIDA_API_PATH || '/api/mcp';
// The device-link (browser sign-in) flow lives on the web app, not the MCP API
// host. Overridable for self-host/testing.
const LINK_BASE = process.env.JIKIDA_LINK_BASE || 'https://app.jikida.io';

/** Single source of truth for the version — read from package.json so the
 * server metadata and User-Agent never drift from the published package. */
function pkgVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return pkg?.version || '0.0.0';
  } catch { return '0.0.0'; }
}
const VERSION = pkgVersion();

const CONFIG_PATH = join(homedir(), '.jikida', 'config.json');

/** Load token from env, then ~/.jikida/config.json fallback. */
function loadToken() {
  if (process.env.JIKIDA_TOKEN) return process.env.JIKIDA_TOKEN;
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return cfg?.token || '';
  } catch { return ''; }
}
// Mutable: the auto device-link flow re-reads/updates it after the user approves
// in the browser, so a call made right after linking picks up the fresh token.
let TOKEN = loadToken();

function saveToken(token) {
  try {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify({ token }, null, 2));
    TOKEN = token;
    return true;
  } catch { return false; }
}

/** Best-effort open the URL in the user's default browser (no-op if headless). */
function openBrowser(url) {
  try {
    const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'cmd' : 'xdg-open';
    const args = platform() === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

/**
 * Device-code sign-in without a paste: ask the API for a code + verification URL,
 * open the browser to it, and poll in the BACKGROUND until the user approves (or
 * it expires). On approval the token is saved so the NEXT tool call just works.
 * MCP tool calls return once and can't block, so we can't "resume" the same call
 * — we open the browser + tell the assistant to re-run once approved.
 * Returns { verification_uri, user_code } or null on failure.
 */
async function startDeviceLink() {
  try {
    const res = await fetch(`${LINK_BASE}/link/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client: `${platform()}-mcp` }),
    });
    if (!res.ok) return null;
    const { device_code, user_code, verification_uri, interval, expires_in } = await res.json();

    openBrowser(verification_uri);

    // Poll in the background; save the token the moment it's approved. Detached
    // from the tool call so it keeps running after we return the message.
    (async () => {
      const deadline = Date.now() + (expires_in || 900) * 1000;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      while (Date.now() < deadline) {
        await wait((interval || 5) * 1000);
        try {
          const poll = await fetch(`${LINK_BASE}/link/poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ device_code }),
          });
          if (!poll.ok) continue;
          const data = await poll.json();
          if (data.status === 'approved' && data.api_key) { saveToken(data.api_key); return; }
          if (data.status === 'denied' || data.status === 'expired') return;
        } catch { /* keep polling */ }
      }
    })();

    return { verification_uri, user_code };
  } catch {
    return null;
  }
}

/**
 * The message returned when a tool needs auth (no token, or a 401). Offers all
 * three paths: (1) AUTO — we already opened the browser sign-in; (2) CLICKABLE —
 * the exact URL + code to open by hand; (3) MANUAL — the `link` command or an
 * env token. If the sign-in page opened, once the user approves (log in / sign
 * up + add a site if needed, then Authorize) they simply RE-RUN the tool and it
 * works — no API-key copy-paste. Disable the auto-open with JIKIDA_NO_BROWSER=1
 * (headless/remote editors).
 */
async function authPrompt(name) {
  const autoOpen = process.env.JIKIDA_NO_BROWSER !== '1';
  const link = autoOpen ? await startDeviceLink() : null;

  const lines = [`"${name}" needs a Jikida account — no API key to copy, just approve in the browser.`, ''];
  if (link) {
    lines.push(
      `✓ Opened the sign-in page in your browser${link.user_code ? ` (code ${link.user_code})` : ''}.`,
      `  If it didn't open: ${link.verification_uri}`,
      `  Sign in (or create an account + add a site), click Authorize — then re-run "${name}". The token is saved automatically.`,
    );
  } else {
    lines.push(
      'To connect this device via the browser (no paste):',
      `  1. Open ${LINK_BASE}/link and follow the prompt, then run \`npx -y @jikida/mcp link\`, or`,
      '  2. Set JIKIDA_TOKEN in your MCP client config (get one at ' + `${LINK_BASE}/developer).`,
    );
  }
  lines.push('', 'Tip: `scan_domain` works right now with no account — a free daily security preview of any public URL.');
  return lines.join('\n');
}

// Server-level instructions: surfaced to the assistant so it uses Jikida
// PROACTIVELY, not only when the user explicitly asks. This is what turns the
// tools from "on demand" into "a security engineer looking over your shoulder".
const SERVER_INSTRUCTIONS = [
  'Jikida is a security layer for the app the user is building. Use it proactively:',
  '',
  '• AFTER you write or edit code touching auth, DB queries, env vars, request bodies,',
  '  file paths, uploads, or anything client-side: immediately run `guard_code` on it,',
  '  fix the highest-severity finding inline, re-run, and tell the user "guard: clean".',
  '  Most vibe-coded security bugs are catchable in the same turn they are written.',
  '• BEFORE the user deploys, ships, merges, or makes a repo public: run `run_vibe_scan`',
  '  (or `scan_repo` for a repo, `scan_domain` for a running URL) as a pre-flight and',
  '  surface anything critical FIRST — a leaked .env or exposed key is far cheaper to',
  '  catch before it goes live than after.',
  '• When you SEE a security smell, flag it unprompted and offer to run the relevant',
  '  check. Watch especially for the mistakes AI-written apps ship: Supabase RLS left',
  '  OFF on a user-data table, Firebase rules in test mode (allow if true), a committed',
  '  .env / serviceAccountKey.json / .db file, a service_role or admin key used in',
  '  client code, secrets in the client bundle, and mutation endpoints that trust a',
  '  client-supplied userId (IDOR).',
  '• The user is always free to SKIP a check or fix — respect that. But surface a',
  '  critical (leaked secret, world-writable DB, exposed admin key) plainly FIRST so',
  '  the choice is informed; never let one go out silently.',
  '• Fix at the LOWEST safe level, never break working code: prefer adding a new file',
  '  or a missing rule (a .gitignore entry, a headers config) over editing logic; for',
  '  anything that changes behaviour or is hard to reverse, show the diff and ask first.',
  '• Engineering discipline while you write: do NOT over-engineer (minimum that works,',
  '  no speculative abstractions). Do NOT reinvent the wheel at TWO levels: use framework',
  '  built-ins + vetted libs for auth/crypto/SQL (not hand-rolled), AND search THIS',
  '  codebase before adding a helper/component/util — reuse or extend what exists instead',
  '  of creating the same thing under a new name or leaving duplicate/unlinked components.',
  '  Follow the project\'s existing patterns. Least privilege by default; validate at the edge.',
  '• Only skip these for trivial UI-only edits. Never fabricate findings — the tools',
  '  report what IS wrong; if a tool needs an account it guides the user to sign in in',
  '  the browser (no API key to paste).',
].join('\n');

const server = new Server(
  { name: 'jikida.io-mcp', version: VERSION },
  { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS }
);

/**
 * Tool descriptions include explicit `WHEN TO USE` guidance so the assistant
 * calls us only for things that need live data or authenticated writes.
 * For general security reasoning (explain a CVE, write a WAF rule from scratch)
 * the assistant should use its own model — cheaper for the user and for us.
 */
const TOOLS = [
  {
    name: 'run_pentest',
    annotations: { title: 'Run a website pentest', readOnlyHint: true },
    description: [
      'Run a live pentest against a URL: TLS/HSTS/CSP, cookie flags, exposed .env/.git/backup files, leaked Supabase/Firebase/S3 keys, source-map leaks and security headers. Returns a graded A-F report with a fix for each finding.',
      '',
      'WORKS WITHOUT A TOKEN: with no JIKIDA_TOKEN it returns a free once-a-day preview (grade + top findings) for any public URL. With a token + the site onboarded, it returns the full report saved to history.',
      '',
      'WHEN TO USE: user asks to "pentest", "audit", "scan", or "check the security of" a running site or app. This tool actually reaches the target.',
      'WHEN NOT TO USE: for a GitHub repo (use scan_repo). For AI-editor code before deploy (use run_vibe_scan / guard_code).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL including scheme, e.g. https://example.com' },
      },
      required: ['url'],
    },
  },
  {
    name: 'run_deep_pentest',
    annotations: { title: 'Run a deep pentest', readOnlyHint: true },
    description: [
      'Run the DEEP pentest pass on a URL you own: everything in run_pentest plus surface discovery, tech fingerprint, a safe error-based SQL-injection probe, admin/login-panel discovery and extra secret patterns. Returns the full graded report saved to history.',
      '',
      'REQUIRES A TOKEN + a plan that allows deep scans (the free/anonymous path returns the surface pentest instead). The server enforces the plan and per-account limits.',
      '',
      'WHEN TO USE: user asks for a "deep pentest", "full pentest", "thorough audit" of a site they own and has connected an account.',
      'WHEN NOT TO USE: for a quick free look — use run_pentest.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL including scheme, e.g. https://example.com' },
      },
      required: ['url'],
    },
  },
  {
    // scan_domain stays as a stable alias of run_pentest for older configs.
    name: 'scan_domain',
    annotations: { title: 'Run a website pentest (alias of run_pentest)', readOnlyHint: true },
    description: [
      'Alias of run_pentest — a live pentest of a URL (TLS, headers, exposed files, leaked keys), graded A-F. Prefer run_pentest / run_deep_pentest by name.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL including scheme, e.g. https://example.com' },
      },
      required: ['url'],
    },
  },
  {
    name: 'check_headers',
    annotations: { title: 'Check security headers', readOnlyHint: true },
    description: [
      'Fetch a URL and return the response security-header set (HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy) plus server banner. Deterministic, ~1 second.',
      'WORKS WITHOUT A TOKEN: this is a public probe (anything curl can do), so it runs keyless — 20 checks/day per IP without a JIKIDA_TOKEN, 200/day with one.',
      '',
      'WHEN TO USE: user asks about the *current* security header state of a specific site. Faster and lighter than scan_domain.',
      'WHEN NOT TO USE: to explain what a header does — answer that from your own knowledge.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
  {
    name: 'list_sites',
    annotations: { title: 'List your sites', readOnlyHint: true },
    description: [
      'List every site registered under the authenticated Jikida account, with plan, connection method, and CNAME status.',
      '',
      'WHEN TO USE: user asks "what sites do I have on jikida", "which sites are protected", or wants a summary of coverage. Requires a valid JIKIDA_TOKEN.',
    ].join('\n'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_monitors',
    annotations: { title: 'List uptime monitors', readOnlyHint: true },
    description: [
      'List every uptime monitor the calling account owns, with current status (up/down), last checked timestamp, and 24h uptime %.',
      '',
      'WHEN TO USE: user asks "are my sites up", "any monitors down", or wants current uptime state.',
    ].join('\n'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_recent_attacks',
    annotations: { title: 'List recent attacks', readOnlyHint: true },
    description: [
      'Return the most recent WAF and honeypot events from the last N hours, with rule, IP, path, action.',
      '',
      'WHEN TO USE: user asks "any attacks recently", "who\'s hitting my site", or is investigating an incident. Live data — the assistant cannot know this without calling us.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'integer', description: 'How far back to look (default 24, max 168)', minimum: 1, maximum: 168 },
        limit: { type: 'integer', description: 'Max rows (default 20, max 100)', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'list_recent_scans',
    annotations: { title: 'List recent scans', readOnlyHint: true },
    description: [
      'Return the user\'s recent pentest and repo/vibe scans from the last N days, with target, grade, and pass/warn/fail counts.',
      '',
      'WHEN TO USE: user asks "what did I scan recently", "show my last pentest", "history of my scans", or wants to compare a new scan against past results. Live account data.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'How far back to look (default 7, max 90)', minimum: 1, maximum: 90 },
        kind: { type: 'string', description: 'Filter by scan kind', enum: ['pentest', 'vibe', 'all'] },
      },
    },
  },
  {
    name: 'explain_verdict',
    annotations: { title: 'Explain a WAF verdict', readOnlyHint: true },
    description: [
      'Given a Jikida attack-log verdict ID or rule ID, return the pattern, target, action, plan tier, and one-paragraph explanation with reproduction and mitigation.',
      '',
      'WHEN TO USE: user asks "why did rule XSS-1 fire", "explain this block", or references a specific verdict/rule ID. Preferred over guessing.',
      'WHEN NOT TO USE: for generic "what is XSS" answers — use your own knowledge.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        verdict_id: { type: 'string', description: 'Attack log row ID or WAF rule ID (e.g. XSS-1, SQLi-3, HONEY)' },
      },
      required: ['verdict_id'],
    },
  },
  {
    name: 'scan_repo',
    annotations: { title: 'Scan a public repo', readOnlyHint: true },
    description: [
      'Scan a public GitHub repo for committed secrets, exposed .env / firebase-adminsdk / serviceAccountKey files, and other SAST-style leaks. Reads the default branch via GitHub raw-content endpoints — no clone, no auth needed.',
      '',
      'WHEN TO USE: user asks "is my repo leaking anything", "did we commit an .env", or is pointing at a specific repo URL on github.com, gitlab.com, or bitbucket.org. Also great before a public repo goes public.',
      'WHEN NOT TO USE: for the user\'s running website — use scan_domain instead. For a private repo — this endpoint has no token so it will get a 404.',
      '',
      'AFTER SCANNING: the response includes a `verify` block. Do NOT just report the raw findings. Open the referenced code for each finding, confirm whether it is a genuine issue in THIS repo, and call verify_finding with your verdict — so the report shows CONFIRMED issues, not just potential ones.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        repo_url: { type: 'string', description: 'Public repo URL on github.com, gitlab.com, or bitbucket.org' },
      },
      required: ['repo_url'],
    },
  },
  {
    name: 'verify_finding',
    annotations: { title: 'Confirm or dismiss a scan finding', readOnlyHint: false },
    description: [
      'Record your verdict on a single finding from a scan_repo / scan_code / pentest scan, AFTER you have checked it against the real code. This is the agentic triage loop: turn "here are N potential issues" into "here are the ones I confirmed".',
      '',
      'WHEN TO USE: right after scan_repo or scan_code, once per finding — open the referenced file/code, decide if the finding is a genuine, exploitable issue in THIS codebase (not a library, test fixture, comment, or already-mitigated case), then call this with confirmed or false_positive plus a one-line evidence proof.',
      'EFFECT: a confirmed finding is emphasised in the report; a false positive is demoted and will not alert. Only affects the scan report — it never changes live-site monitoring alerts.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        scan_id: { type: 'string', description: 'The scan_id returned by scan_repo / scan_code' },
        finding_id: { type: 'string', description: 'The finding.id to verify' },
        verdict: { type: 'string', enum: ['confirmed', 'false_positive'], description: 'confirmed = a genuine issue you proved; false_positive = could not reproduce / not applicable' },
        evidence: { type: 'string', description: 'One-line proof, e.g. "src/db.js:12 concatenates req.query into SQL"' },
        finding_title: { type: 'string', description: 'The finding title (for the audit record)' },
      },
      required: ['scan_id', 'finding_id', 'verdict'],
    },
  },
  {
    name: 'run_vibe_scan',
    annotations: { title: 'Run a vibe-coder scan', readOnlyHint: true },
    description: [
      'Run a vibe-coder scan against a LIVE URL: exposed secrets in the served bundle, open S3 buckets, wide-open Supabase RLS / Firebase rules, and other misconfigurations vibe-coded apps ship by default. Pro-tier — plan-gated per site.',
      '',
      'WHEN TO USE: user asks "is my deployed app leaking anything", "scan my live site for exposed keys / open buckets", right after a deploy.',
      'WHEN NOT TO USE: for a GitHub repo (use scan_repo). For a general header/TLS grade (use scan_domain). Requires a token on a plan that includes vibe scans.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The live URL to scan (e.g. https://myapp.com)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'guard_code',
    annotations: { title: 'Guard a code snippet', readOnlyHint: true },
    description: [
      'Run a fast pattern check on a code snippet the user just wrote (or is about to write) and return security findings: server secrets on the client, hardcoded API keys, SQL concatenation, unbounded queries, missing input validation, unrate-limited auth routes, dynamic eval.',
      'WORKS WITHOUT A TOKEN: this is pure static analysis on code the caller already has — nothing leaves as account data — so it runs keyless (30 checks/day per IP without a JIKIDA_TOKEN, 500/day with one). Great for a first-touch security pass with zero signup.',
      '',
      'WHEN TO USE: after writing anything that touches auth, DB, env vars, request bodies, or is in a client-side file. Also whenever the user pastes a chunk of code and asks "is this safe?".',
      'WHEN NOT TO USE: as a substitute for a full pentest — this is heuristic, not exhaustive. Use scan_domain for the running app.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The code snippet to check (max 60000 chars)' },
        language: { type: 'string', description: 'Language hint (js, ts, py, php, go, rb, java)' },
        file_path: { type: 'string', description: 'Relative path of the file so we can tell client vs server (e.g. app/api/route.ts, src/pages/index.tsx)' },
      },
      required: ['code'],
    },
  },
  {
    name: 'get_security_preferences',
    annotations: { title: 'Read security preferences', readOnlyHint: true },
    description: [
      'Return the user\'s account-scoped security preferences. These are instructions the user wants YOU (the AI) to remember and honor every session — e.g. "never scan a production site without asking", "always block .env probes".',
      '',
      'WHEN TO USE: at the START of a new coding session, or before doing anything destructive/scan-related on a Jikida-protected site. Read once, apply throughout the session.',
      'WHEN NOT TO USE: for per-file or per-project settings — those live in the user\'s own repo config.',
    ].join('\n'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_security_preference',
    annotations: { title: 'Save a security preference', destructiveHint: true },
    description: [
      'Save a single security preference on the user\'s account so it persists across sessions and devices. Use short snake_case keys (e.g. never_scan_production_without_ask). Value is stored verbatim as JSON.',
      '',
      'WHEN TO USE: user says "remember that I never want you to X" or "always do Y before Z" in a security context. Confirm the key and value with the user before saving.',
      'WHEN NOT TO USE: for ephemeral session state — keep that in your own memory.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Snake-case slug, e.g. never_scan_production_without_ask' },
        value: { description: 'Any JSON value (boolean, string, number, object, array, null)' },
      },
      required: ['key'],
    },
  },
  {
    name: 'check_s3_bucket',
    annotations: { title: 'Check an S3 bucket', readOnlyHint: true },
    description: [
      'Probe a public AWS S3 bucket for open ACLs. HEAD + anonymous ListBucket only — no AWS credentials required, no writes. Flags AllUsers / AuthenticatedUsers grants and whether the bucket allows anonymous listing. WORKS WITHOUT A TOKEN: keyless (15 probes/day per IP without a JIKIDA_TOKEN, 60/day with one).',
      '',
      'WHEN TO USE: user says "is my S3 bucket public", "check this bucket", or pastes a bucket URL. Also part of the vibe-audit runbook.',
      'WHEN NOT TO USE: for private buckets that require authentication — this endpoint has no AWS creds so it will just report "not reachable".',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        bucket: { type: 'string', description: 'Bucket name (3-63 chars, lowercase, hyphens allowed)' },
        region: { type: 'string', description: 'AWS region (default us-east-1)' },
      },
      required: ['bucket'],
    },
  },
  {
    name: 'scan_aws',
    annotations: { title: 'Scan a connected AWS account', readOnlyHint: true },
    description: [
      'Run a READ-ONLY cloud-security review of a connected AWS account against the AWS Well-Architected best practices, and return the graded findings. Checks public S3 buckets, over-permissioned IAM, a root account without MFA, open security groups, unencrypted EBS/RDS, CloudTrail/Config/VPC-flow-logs, plus cost-waste checks (idle Elastic IPs, stopped instances still billing for storage). Each finding names the exact resource and the fix.',
      '',
      'REQUIRES A TOKEN and an AWS account already connected in the dashboard (read-only CloudFormation role — no keys to paste). Connect one at app.jikida.io/aws. Metered against the plan\'s monthly AWS-scan cap; Free gets one lifetime scan with critical fixes locked until upgrade.',
      '',
      'WHEN TO USE: user asks "review my AWS account", "is my cloud secure", "check my AWS for public buckets / root MFA / open ports / idle cost". Pass the account id only when the user has several connected; omit to scan the most recent.',
      'WHEN NOT TO USE: for a single public S3 bucket with no account connected — use check_s3_bucket (keyless). For a website or repo — use scan_domain or scan_repo.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional connected-account id (nano id). Omit to scan the most recently connected account.' },
      },
    },
  },
  {
    name: 'list_cves',
    annotations: { title: 'List CVEs', readOnlyHint: true },
    description: [
      'Look up known CVEs affecting a package via osv.dev (Open Source Vulnerabilities). Returns the 30 most-recent vulnerabilities with severity, affected version ranges, and advisory URLs.',
      '',
      'WHEN TO USE: user asks "any CVEs in X", "is package Y safe", or you spot a dependency in code they just wrote. Also useful before recommending a package.',
      'WHEN NOT TO USE: for private/internal packages — osv.dev only knows about public ecosystems (npm, PyPI, Packagist, Go, RubyGems, crates.io, Maven, NuGet).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        package: { type: 'string', description: 'Package name, e.g. "lodash" or "django"' },
        ecosystem: { type: 'string', enum: ['npm', 'PyPI', 'Packagist', 'Go', 'RubyGems', 'crates.io', 'Maven', 'NuGet'], description: 'Package ecosystem (default npm)' },
        version: { type: 'string', description: 'Optional exact version to filter to' },
      },
      required: ['package'],
    },
  },
  {
    name: 'add_waf_rule',
    annotations: { title: 'Add a WAF rule', destructiveHint: true },
    description: [
      'PRO TIER + DESTRUCTIVE-ADJACENT: create a custom WAF rule on the user\'s account. The rule joins the policy every Jikida SDK enforces, live within ~5 minutes. ALWAYS show the user the exact pattern, target and action and get an explicit yes before calling.',
      '',
      'WHEN TO USE: the user asks to block a specific attack pattern, path or payload across their sites ("block anything hitting /wp-admin", "block requests containing this payload").',
      'WHEN NOT TO USE: for blocking a single IP — use block_ip. For per-endpoint rate limits — those are endpoint rules in the dashboard.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression the rule matches (case-insensitive), e.g. "/wp-admin" or "union\\\\s+select"' },
        target: { type: 'string', enum: ['url', 'body', 'headers', 'query'], description: 'Which part of the request the pattern runs against' },
        action: { type: 'string', enum: ['block', 'challenge', 'allow'], description: 'What happens on match' },
        category: { type: 'string', description: 'Optional short category slug, e.g. "custom" or "scanner"' },
        description: { type: 'string', description: 'Optional human note stored with the rule' },
      },
      required: ['pattern', 'target', 'action'],
    },
  },
  {
    name: 'block_ip',
    annotations: { title: 'Block an IP or ASN', destructiveHint: true },
    description: [
      'PRO TIER + DESTRUCTIVE-ADJACENT: block an IPv4/IPv6 address or CIDR range across the user\'s sites (or one site via site_id). Enforced by every SDK within ~5 minutes. ALWAYS confirm the exact IP/range with the user before calling — a wrong CIDR can block real users.',
      '',
      'WHEN TO USE: the user says "block this IP", typically after seeing it in list_recent_attacks.',
      'WHEN NOT TO USE: ASN-wide blocks (not supported yet — block the specific ranges), or attack patterns — use add_waf_rule for those.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        ip_or_asn: { type: 'string', description: 'IPv4/IPv6 address or CIDR, e.g. "203.0.113.9" or "203.0.113.0/24"' },
        note: { type: 'string', description: 'Optional note about why this was blocked' },
        site_id: { type: 'string', description: 'Optional site nano ID to scope the block to one site; omit for all sites' },
      },
      required: ['ip_or_asn'],
    },
  },
  {
    name: 'pentest_status',
    annotations: { title: 'Check pentest status', readOnlyHint: true },
    description: [
      'Look up the status of a pentest run on the user\'s account. Without run_id, returns the most-recent scan across all sites. With run_id, returns that specific scan\'s state — useful for polling while a long scan runs.',
      '',
      'WHEN TO USE: user just kicked off a pentest and wants to know when it\'s done, or wants to see the last pentest verdict for their site.',
      'WHEN NOT TO USE: for the vibe scan history — use list_recent_scans with kind:"vibe" instead.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'integer', description: 'Optional pentest run ID. If omitted, returns the most recent scan.' },
      },
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

/**
 * Turn a structured Jikida API error into a message the assistant can act on.
 * The API returns { error: <code>, message: <text>, fix_url?, sites_url?, onboard_url? }.
 * We flatten that into human-readable text with the actionable URL surfaced.
 */
function friendlyError(status, body) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    return `Jikida returned HTTP ${status}. Raw response: ${body.slice(0, 400)}`;
  }
  const bits = [];
  if (parsed.message) bits.push(parsed.message);
  else if (parsed.error) bits.push(parsed.error);
  else bits.push(`HTTP ${status}`);
  for (const key of ['fix_url', 'sites_url', 'onboard_url', 'upgrade_url', 'docs']) {
    if (parsed[key]) bits.push(`→ ${parsed[key]}`);
  }
  return bits.join('\n');
}

// run_pentest / run_deep_pentest are the assistant-facing names for a live URL
// pentest; both hit the same scan_domain endpoint. run_deep_pentest adds the
// deep pass (authenticated, saved to history) and needs a token + a plan that
// allows it — the server enforces that and degrades gracefully otherwise.
const ENDPOINT_ALIAS = { run_pentest: 'scan_domain', run_deep_pentest: 'scan_domain' };
const DEEP_TOOLS = new Set(['run_deep_pentest']);

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  const endpoint = ENDPOINT_ALIAS[name] || name;
  const payload = DEEP_TOOLS.has(name) ? { ...(args ?? {}), depth: 'deep' } : (args ?? {});

  // Tools that need a real account (they read the user's sites/monitors/etc.)
  // still require a token. But scan_domain works keyless — the server returns a
  // free once-a-day teaser scan for any public URL — so we let it through even
  // with no token, and surface that value instead of a hard refusal.
  const KEYLESS_OK = new Set(['scan_domain', 'run_pentest', 'guard_code', 'check_headers', 'check_s3_bucket']);
  if (!TOKEN && !KEYLESS_OK.has(name)) {
    return { content: [{ type: 'text', text: await authPrompt(name) }], isError: true };
  }

  try {
    const response = await fetch(`${API_BASE}${API_PATH}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TOKEN}`,
        'User-Agent': `@jikida/mcp/${VERSION}`,
      },
      body: JSON.stringify(payload),
    });

    const body = await response.text();

    if (!response.ok) {
      // 401 = missing/expired/invalid token → kick off browser sign-in (no paste)
      // so the user authorizes and just re-runs the tool. 429 quota etc. keep the
      // structured friendlyError (it already surfaces the upgrade_url).
      if (response.status === 401) {
        return { content: [{ type: 'text', text: await authPrompt(name) }], isError: true };
      }

      return {
        content: [{ type: 'text', text: friendlyError(response.status, body) }],
        isError: true,
      };
    }

    return { content: [{ type: 'text', text: body }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Could not reach Jikida (${err.message}). If this persists, https://app.jikida.io/status shows realtime status.` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
