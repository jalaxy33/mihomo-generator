import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { colors } from "../colors.js";
import {
  checkActiveGroups,
  fetchMihomoState,
  fetchProxies,
  runApiChecks,
  warmupGroups,
} from "./api.js";
import { lookupIpInfo, runProbes } from "./probes.js";
import { runQualityProbes, runSpeedTests } from "./quality.js";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const STATUS_LABEL = {
  pass: colors.green("PASS"),
  fail: colors.red("FAIL"),
  warn: colors.yellow("WARN"),
  skip: colors.dim("SKIP"),
};

function usage() {
  return `Usage: node bin/verify-config [options]

Options:
  --controller URL   Mihomo external-controller (default: MIHOMO_CONTROLLER or http://127.0.0.1:9090)
  --secret VALUE     Mihomo API secret (default: MIHOMO_SECRET or empty)
  --proxy URL        HTTP proxy/mixed-port for egress probes (default: MIHOMO_PROXY or http://127.0.0.1:7890)
  --checks FILE      Verification definition file (default: checks/verify.json)
  --timeout MS       Per-request timeout in milliseconds (default: 8000)
  --offline          Run API/rule/group checks only; skip egress probes
  --quality          Run multi-sample latency/jitter checks and download speed tests
  --deep             Query additional IP info for exit IPs (ip-api.com / ipwho.is)
  --json             Print machine-readable JSON
  -h, --help         Show this help

Exit code is non-zero when any check fails. Warnings do not fail the run.
`;
}

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {
    controller: process.env.MIHOMO_CONTROLLER || "http://127.0.0.1:9090",
    secret: process.env.MIHOMO_SECRET || "",
    proxy: process.env.MIHOMO_PROXY || "http://127.0.0.1:7890",
    checks: path.join(PROJECT_ROOT, "checks", "verify.json"),
    timeoutMs: 8000,
    offline: false,
    quality: false,
    deep: false,
    json: false,
    help: false,
  };
  const takeValue = (index, flag) => {
    if (index + 1 >= argv.length) fail(`${flag} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--controller") {
      options.controller = takeValue(i, arg);
      i += 1;
    } else if (arg === "--secret") {
      options.secret = takeValue(i, arg);
      i += 1;
    } else if (arg === "--proxy") {
      options.proxy = takeValue(i, arg);
      i += 1;
    } else if (arg === "--checks") {
      options.checks = path.resolve(process.cwd(), takeValue(i, arg));
      i += 1;
    } else if (arg === "--timeout") {
      const value = Number(takeValue(i, arg));
      if (!Number.isInteger(value) || value <= 0)
        fail("--timeout must be a positive integer");
      options.timeoutMs = value;
      i += 1;
    } else if (arg === "--offline") {
      options.offline = true;
    } else if (arg === "--quality") {
      options.quality = true;
    } else if (arg === "--deep") {
      options.deep = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }
  return options;
}

function loadChecks(filePath) {
  if (!fs.existsSync(filePath)) fail(`checks file not found: ${filePath}`);
  let text = fs.readFileSync(filePath, "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON in ${filePath}: ${error.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    fail("checks file must be a JSON object");
  }
  if (!Array.isArray(data.probes))
    fail("checks file must contain probes array");
  return data;
}

async function runDeepLookups(results, options) {
  const exitIps = new Map();
  for (const result of results) {
    if (!result.exitIp) continue;
    if (!exitIps.has(result.exitIp)) exitIps.set(result.exitIp, new Set());
    if (result.loc) exitIps.get(result.exitIp).add(result.loc);
  }
  if (exitIps.size === 0) return [];

  const extra = [];
  for (const [ip, locs] of exitIps) {
    try {
      const info = await lookupIpInfo(options.proxy, ip, options.timeoutMs);
      const warnings = [];
      if (info.proxy === true) warnings.push("proxy=true");
      if (info.hosting === true) warnings.push("hosting=true");
      for (const loc of locs) {
        if (info.countryCode && info.countryCode !== loc) {
          warnings.push(`country=${info.countryCode} but trace loc=${loc}`);
        }
      }
      extra.push({
        id: `ip:${ip}`,
        category: "risk",
        status: warnings.length > 0 ? "warn" : "pass",
        detail:
          `source=${info.source} country=${info.countryCode || "-"} ` +
          `org=${info.org || "-"} asn=${info.asn || "-"} ` +
          `proxy=${info.proxy ?? "-"} hosting=${info.hosting ?? "-"}` +
          (warnings.length > 0 ? ` (${warnings.join("; ")})` : ""),
      });
    } catch (error) {
      extra.push({
        id: `ip:${ip}`,
        category: "risk",
        status: "warn",
        detail: `lookup failed: ${error.message}`,
      });
    }
  }
  return extra;
}

function summarize(checks) {
  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const check of checks) {
    if (check.status in summary) summary[check.status] += 1;
  }
  return summary;
}

function printHuman(report) {
  console.log(
    `mihomo=${report.mihomoVersion} controller=${report.controller} proxy=${report.proxy}`,
  );
  for (const check of report.checks) {
    const label = STATUS_LABEL[check.status] || check.status.toUpperCase();
    console.log(
      `${label}  ${colors.dim(`[${check.category}]`)} ${colors.bold(check.id)}: ${check.detail}`,
    );
  }
  const s = report.summary;
  console.log(
    `Summary: pass=${s.pass} fail=${s.fail} warn=${s.warn} skip=${s.skip}`,
  );
}

export async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`verify-config: ${error.message}`);
    console.error(usage());
    process.exit(1);
  }
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  let report;
  try {
    const expectations = loadChecks(options.checks);
    const state = await fetchMihomoState(
      options.controller,
      options.secret,
      options.timeoutMs,
    );
    const checks = runApiChecks(state, expectations);

    if (options.offline) {
      checks.push(checkActiveGroups(state.proxies, expectations));
      checks.push({
        id: "egress-probes",
        category: "egress",
        status: "skip",
        detail: "skipped by --offline",
      });
      if (options.quality) {
        checks.push({
          id: "quality-checks",
          category: "quality",
          status: "skip",
          detail: "skipped by --offline",
        });
      }
    } else {
      const warmup = await warmupGroups(
        options.controller,
        options.secret,
        expectations.warmupGroups,
        Math.max(options.timeoutMs * 2, 12000),
      );
      if (warmup) {
        checks.push({
          id: "groups-warmup",
          category: "groups",
          status: warmup.ok ? "pass" : "warn",
          detail: warmup.detail,
        });
      }
      const activeProxies = await fetchProxies(
        options.controller,
        options.secret,
        options.timeoutMs,
      ).catch(() => state.proxies);
      checks.push(checkActiveGroups(activeProxies, expectations));
      const probeResults = await runProbes(expectations.probes, {
        proxyUrl: options.proxy,
        timeoutMs: options.timeoutMs,
        defaultWarnMs: expectations.probeWarnMs ?? 2000,
        warnMsByCategory: expectations.probeWarnMsByCategory,
      });
      checks.push(...probeResults);
      if (options.quality) {
        const qualityProxies = await fetchProxies(
          options.controller,
          options.secret,
          options.timeoutMs,
        ).catch(() => activeProxies);
        checks.push(
          ...(await runQualityProbes(expectations.qualityProbes, {
            proxyUrl: options.proxy,
            timeoutMs: options.timeoutMs,
            proxies: qualityProxies,
          })),
        );
        checks.push(
          ...(await runSpeedTests(expectations.speedTests, {
            proxyUrl: options.proxy,
            timeoutMs: Math.max(options.timeoutMs, 15000),
            proxies: qualityProxies,
          })),
        );
      }
      if (options.deep) {
        checks.push(...(await runDeepLookups(probeResults, options)));
      }
    }

    report = {
      timestamp: new Date().toISOString(),
      controller: options.controller,
      proxy: options.proxy,
      mihomoVersion: state.version.version,
      summary: summarize(checks),
      checks,
    };
  } catch (error) {
    console.error(`verify-config: ${error.message}`);
    process.exit(1);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHuman(report);
  }
  process.exit(report.summary.fail > 0 ? 1 : 0);
}
