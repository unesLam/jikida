#!/usr/bin/env node
/**
 * jikida-scan — fast, template-based web security scanner for the terminal & CI.
 *
 *   npx @jikida/scan example.com
 *   npx @jikida/scan https://example.com --json
 *   npx @jikida/scan example.com --sarif > results.sarif
 *   npx @jikida/scan example.com --fail-on high   # non-zero exit for CI
 *
 * Runs local checks (headers, cookies, exposed secrets, .env/.git files) and
 * augments with the Jikida hosted grade. No account needed to start.
 */
import { scan, VERSION } from './index.js';
import { scanRepo } from './repo.js';
import { toSarif } from './sarif.js';

const SEV_ORDER = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const C = process.stdout.isTTY
  ? { r: '\x1b[31m', y: '\x1b[33m', g: '\x1b[32m', b: '\x1b[34m', dim: '\x1b[2m', bold: '\x1b[1m', x: '\x1b[0m', red: '\x1b[41m\x1b[97m', mag: '\x1b[35m' }
  : { r: '', y: '', g: '', b: '', dim: '', bold: '', x: '', red: '', mag: '' };

const SEV_COLOR = { critical: C.red, high: C.r, medium: C.y, low: C.b, info: C.dim };
const SEV_LABEL = { critical: 'CRIT', high: 'HIGH', medium: 'MED ', low: 'LOW ', info: 'INFO' };

function parseArgs(argv) {
  const o = { targets: [], json: false, sarif: false, paths: true, hosted: true, deep: true, active: false, crawl: 1, authHeaders: [], failOn: null, timeout: 12000, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--sarif') o.sarif = true;
    else if (a === '--no-paths') o.paths = false;
    else if (a === '--no-deep') o.deep = false;
    else if (a === '--active') o.active = true;
    else if (a === '--crawl') o.crawl = Math.max(1, Math.min(20, parseInt(argv[++i], 10) || 5));
    else if (a === '--cookie') o.cookie = argv[++i];
    else if (a === '--basic') o.basic = argv[++i];
    else if (a === '--bearer') o.bearer = argv[++i];
    else if (a === '--auth-header') o.authHeaders.push(argv[++i]);
    else if (a === '--no-hosted' || a === '--offline') o.hosted = false;
    else if (a === '--quiet' || a === '-q') o.quiet = true;
    else if (a === '--fail-on') o.failOn = argv[++i];
    else if (a === '--timeout') o.timeout = parseInt(argv[++i], 10) || 12000;
    else if (a === '--version' || a === '-v') { console.log(VERSION); process.exit(0); }
    else if (a === '--help' || a === '-h') { help(); process.exit(0); }
    else if (a.startsWith('-')) { console.error(`Unknown flag: ${a}`); process.exit(2); }
    else o.targets.push(a);
  }
  return o;
}

function help() {
  console.log(`jikida-scan v${VERSION} — template-based web security scanner

USAGE
  npx @jikida/scan <url> [url2 ...] [options]
  npx @jikida/scan repo [path]     [options]   # scan a local working tree

REPO SCAN (offline)
  Walks a directory for committed secrets, known-bad dependencies and unsafe
  Dockerfile / GitHub Actions config. No network, no account.
    npx @jikida/scan repo .
    npx @jikida/scan repo . --sarif > repo.sarif
    npx @jikida/scan repo . --fail-on high        # gate a CI job

OPTIONS
  --json             Output the full report as JSON
  --sarif            Output SARIF 2.1.0 (for GitHub code scanning / CI)
  --fail-on <sev>    Exit non-zero if a finding at or above <sev> exists
                     (info|low|medium|high|critical)
  --crawl <n>        Also scan up to n same-origin pages (default 1)
  --active           Run the safe active checks (error-based SQLi probe)
  --cookie <str>     Send a Cookie header (authenticated scan)
  --bearer <token>   Send Authorization: Bearer <token>
  --basic <u:p>      Send HTTP Basic auth
  --auth-header <h>  Add a raw request header "Name: value" (repeatable)
  --no-paths         Skip probing sensitive files (.env/.git/…)
  --no-deep          Skip deep surface checks (security.txt, sourcemaps, listing)
  --offline          Local checks only; skip the Jikida hosted grade
  --timeout <ms>     Per-request timeout (default 12000)
  -q, --quiet        Only print findings (no banner/summary)
  -v, --version      Print version
  -h, --help         Show this help

EXAMPLES
  npx @jikida/scan example.com
  npx @jikida/scan example.com --crawl 10 --active
  npx @jikida/scan example.com --cookie "session=abc123"   # behind login
  npx @jikida/scan example.com --fail-on high
  npx @jikida/scan example.com --sarif > results.sarif

  Set JIKIDA_TOKEN for the full hosted report (get one at
  https://app.jikida.io/developer). Without it you still get local checks plus a
  free daily hosted grade.

Docs: https://jikida.io/online-website-security-scanner`);
}

function printReport(report, o) {
  if (!o.quiet) {
    const gcolor = report.grade === 'F' ? C.red : report.grade === 'D' ? C.r : report.grade.startsWith('A') ? C.g : C.y;
    console.log(`\n${C.bold}jikida-scan${C.x} ${C.dim}v${report.version}${C.x}  ${C.bold}${report.url}${C.x}`);
    const extra = [];
    if (report.authenticated) extra.push('authenticated');
    if (report.tech && report.tech.length) extra.push(report.tech.join(', '));
    if (report.crawled && report.crawled.length) extra.push(`${report.crawled.length + 1} pages`);
    console.log(`${C.dim}${report.templatesRun} templates · ${report.status} · ${report.https ? 'https' : C.r + 'http (not encrypted)' + C.x}${extra.length ? ' · ' + extra.join(' · ') : ''}${C.x}`);
    console.log(`Grade ${gcolor}${C.bold} ${report.grade} ${C.x}   ` +
      `${C.red} ${report.counts.critical} crit ${C.x} ${C.r}${report.counts.high} high${C.x} ` +
      `${C.y}${report.counts.medium} med${C.x} ${C.b}${report.counts.low} low${C.x} ${C.dim}${report.counts.info} info${C.x}\n`);
  }

  if (!report.findings.length) {
    if (!o.quiet) console.log(`${C.g}✓ No issues matched. Clean at this depth.${C.x}\n`);
    return;
  }

  for (const f of report.findings) {
    const col = SEV_COLOR[f.severity] || '';
    console.log(`${col} ${SEV_LABEL[f.severity]} ${C.x} ${C.bold}${f.name}${C.x}` + (f.cwe ? ` ${C.dim}${f.cwe}${C.x}` : ''));
    console.log(`      ${f.evidence}`);
    if (f.remediation) console.log(`      ${C.g}fix${C.x} ${f.remediation}`);
    console.log('');
  }

  if (!o.quiet && report.hosted && report.hosted.grade) {
    console.log(`${C.mag}Jikida hosted grade:${C.x} ${report.hosted.grade}` +
      (report.hosted.url ? `  ${C.dim}full report: ${report.hosted.url}${C.x}` : ''));
    console.log('');
  }
}

function worstSeverity(findings) {
  return findings.reduce((w, f) => Math.max(w, SEV_ORDER[f.severity] ?? 0), -1);
}

function printRepoReport(report, o) {
  if (!o.quiet) {
    const gcolor = report.grade === 'F' ? C.red : report.grade === 'D' ? C.r : report.grade.startsWith('A') ? C.g : C.y;
    console.log(`\n${C.bold}jikida-scan repo${C.x} ${C.dim}v${report.version}${C.x}  ${C.bold}${report.url}${C.x}`);
    console.log(`${C.dim}${report.filesScanned} files · ${report.templatesRun} rules · offline${C.x}`);
    console.log(`Grade ${gcolor}${C.bold} ${report.grade} ${C.x}   ` +
      `${C.red} ${report.counts.critical} crit ${C.x} ${C.r}${report.counts.high} high${C.x} ` +
      `${C.y}${report.counts.medium} med${C.x} ${C.b}${report.counts.low} low${C.x} ${C.dim}${report.counts.info} info${C.x}\n`);
  }
  if (!report.findings.length) {
    if (!o.quiet) console.log(`${C.g}✓ No secrets, risky dependencies or unsafe Docker/CI config found.${C.x}\n`);
    return;
  }
  for (const f of report.findings) {
    const col = SEV_COLOR[f.severity] || '';
    console.log(`${col} ${SEV_LABEL[f.severity]} ${C.x} ${C.bold}${f.name}${C.x}` + (f.cwe ? ` ${C.dim}${f.cwe}${C.x}` : ''));
    console.log(`      ${f.evidence}`);
    if (f.remediation) console.log(`      ${C.g}fix${C.x} ${f.remediation}`);
    console.log('');
  }
}

/**
 * POST a finished repo/local scan's findings to the Jikida webapp so the user
 * gets a persisted, graded report at app.jikida.io/local. The repo scan runs
 * fully locally; only the findings (not source) are sent, and only when the
 * user has set JIKIDA_TOKEN. Best-effort: never fails the scan.
 */
async function postLocalScan(report, { apiBase, token }) {
  if (!token) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(`${apiBase}/api/mcp/local_scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        target: report.url || report.host || 'Local project',
        source: 'cli',
        findings: report.findings || [],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function runRepo(o) {
  const path = o.targets[1] || '.';
  const apiBase = process.env.JIKIDA_API || 'https://app.jikida.io';
  const token = process.env.JIKIDA_TOKEN || null;
  let report;
  try {
    report = scanRepo(path, {});
  } catch (err) {
    if (o.json || o.sarif) { process.stdout.write(JSON.stringify({ tool: '@jikida/scan', version: VERSION, mode: 'repo', url: path, error: err.message, findings: [], grade: '?', counts: {} }, null, 2) + '\n'); }
    else console.error(`${C.r}✗ ${path}: ${err.message}${C.x}`);
    process.exit(2);
  }
  if (o.sarif) process.stdout.write(JSON.stringify(toSarif(report), null, 2) + '\n');
  else if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else printRepoReport(report, o);

  // Persist the result to the Jikida webapp when a token is set — nothing but
  // the findings leaves the machine, and it is opt-in via JIKIDA_TOKEN.
  if (o.hosted !== false && token) {
    const hosted = await postLocalScan(report, { apiBase, token });
    if (hosted && hosted.report_url && !o.quiet && !o.json && !o.sarif) {
      console.log(`${C.mag}Saved to Jikida:${C.x} ${C.dim}${hosted.report_url}${C.x}`);
    }
  }

  if (o.failOn) {
    const threshold = SEV_ORDER[o.failOn];
    if (threshold === undefined) { console.error(`--fail-on: unknown severity "${o.failOn}"`); process.exit(2); }
    if (worstSeverity(report.findings) >= threshold) process.exit(1);
  }
  process.exit(0);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.targets[0] === 'repo') { await runRepo(o); return; }
  if (!o.targets.length) { help(); process.exit(o.json || o.sarif ? 0 : 2); }

  const reports = [];
  for (const target of o.targets) {
    try {
      reports.push(await scan(target, {
        paths: o.paths, hosted: o.hosted, deep: o.deep, active: o.active, crawl: o.crawl,
        cookie: o.cookie, basic: o.basic, bearer: o.bearer, authHeaders: o.authHeaders, timeout: o.timeout,
      }));
    } catch (err) {
      reports.push({ tool: '@jikida/scan', version: VERSION, url: target, error: err.message, findings: [], grade: '?', counts: {} });
    }
  }

  if (o.sarif) {
    // Merge all runs into one SARIF doc.
    const merged = toSarif({ ...reports[0], findings: reports.flatMap((r) => r.findings || []) });
    process.stdout.write(JSON.stringify(merged, null, 2) + '\n');
  } else if (o.json) {
    process.stdout.write(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2) + '\n');
  } else {
    for (const r of reports) {
      if (r.error) { console.error(`${C.r}✗ ${r.url}: ${r.error}${C.x}`); continue; }
      printReport(r, o);
    }
  }

  if (o.failOn) {
    const threshold = SEV_ORDER[o.failOn];
    if (threshold === undefined) { console.error(`--fail-on: unknown severity "${o.failOn}"`); process.exit(2); }
    const worst = Math.max(...reports.map((r) => worstSeverity(r.findings || [])), -1);
    if (worst >= threshold) process.exit(1);
  }
  process.exit(0);
}

main();
