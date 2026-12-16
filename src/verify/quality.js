import { measureDownloadViaProxy, requestViaProxy } from "./http.js";

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const index = Math.ceil((p / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(sortedValues.length - 1, index))];
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function resolveProxyNode(proxies, groupName) {
  if (!groupName || !proxies) return null;
  if (groupName === "DIRECT" || groupName === "REJECT") return groupName;
  const visited = new Set();
  let current = groupName;
  while (current && !visited.has(current)) {
    visited.add(current);
    const entry = proxies[current];
    if (!entry || !entry.now) return current;
    current = entry.now;
  }
  return current || null;
}

export function summarizeLatencySamples(samples) {
  const total = samples.length;
  const okTimes = [];
  for (const sample of samples) {
    if (sample.ok && typeof sample.ttfbMs === "number") {
      okTimes.push(sample.ttfbMs);
    }
  }
  const succeeded = okTimes.length;
  const failed = total - succeeded;
  const lossPct = total > 0 ? round1((failed / total) * 100) : 100;

  if (succeeded === 0) {
    return {
      total,
      succeeded,
      failed,
      lossPct,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      jitterMs: null,
    };
  }

  let jitterSum = 0;
  for (let i = 1; i < okTimes.length; i += 1) {
    jitterSum += Math.abs(okTimes[i] - okTimes[i - 1]);
  }
  const jitterMs =
    okTimes.length > 1 ? Math.round(jitterSum / (okTimes.length - 1)) : 0;

  const sorted = [...okTimes].sort((a, b) => a - b);
  return {
    total,
    succeeded,
    failed,
    lossPct,
    minMs: sorted[0],
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1],
    jitterMs,
  };
}

export function evaluateQualitySummary(spec, stats, node = null) {
  const nodeSuffix = node ? ` node=${node}` : "";
  if (stats.succeeded === 0) {
    return {
      status: "fail",
      detail: `loss=${stats.failed}/${stats.total}(${stats.lossPct}%)${nodeSuffix}`,
      stats,
      ...(node ? { node } : {}),
    };
  }

  const reasons = [];
  let status = "pass";

  if (typeof spec.failLossPct === "number" && stats.lossPct > spec.failLossPct) {
    status = "fail";
    reasons.push(`loss>${spec.failLossPct}%`);
  } else {
    if (stats.failed > 0) {
      status = "warn";
      reasons.push(`loss=${stats.lossPct}%`);
    }
    if (typeof spec.warnP50Ms === "number" && stats.p50Ms > spec.warnP50Ms) {
      status = "warn";
      reasons.push(`p50>${spec.warnP50Ms}ms`);
    }
    if (
      typeof spec.warnJitterMs === "number" &&
      stats.jitterMs > spec.warnJitterMs
    ) {
      status = "warn";
      reasons.push(`jitter>${spec.warnJitterMs}ms`);
    }
  }

  const metrics =
    `loss=${stats.failed}/${stats.total}(${stats.lossPct}%) ` +
    `min=${stats.minMs}ms p50=${stats.p50Ms}ms p95=${stats.p95Ms}ms ` +
    `max=${stats.maxMs}ms jitter=${stats.jitterMs}ms${nodeSuffix}`;
  const detail =
    reasons.length > 0 ? `${metrics} (${reasons.join("; ")})` : metrics;

  return {
    status,
    detail,
    stats,
    ...(node ? { node } : {}),
  };
}

export function evaluateSpeedResult(spec, result, node = null) {
  const nodeSuffix = node ? ` node=${node}` : "";
  const allowedStatus = spec.expect?.status || [200, 206];
  if (!allowedStatus.includes(result.status)) {
    return {
      status: "fail",
      detail: `status=${result.status}, expected=${allowedStatus.join("/")}${nodeSuffix}`,
      ...(node ? { node } : {}),
    };
  }
  if (!result.bytes || result.bytes <= 0) {
    return {
      status: "fail",
      detail: `empty download (status=${result.status})${nodeSuffix}`,
      ...(node ? { node } : {}),
    };
  }

  const mbps = round1(result.mbps);
  const mbPerSec = round1(result.mbPerSec);
  const sizeMb = round1(result.bytes / (1024 * 1024));
  const downloadSec = round1(result.timing.downloadMs / 1000);

  let status = "pass";
  let note = "";
  if (typeof spec.failMbps === "number" && mbps < spec.failMbps) {
    status = "fail";
    note = ` (slow: <${spec.failMbps} Mbps)`;
  } else if (typeof spec.warnMbps === "number" && mbps < spec.warnMbps) {
    status = "warn";
    note = ` (slow: <${spec.warnMbps} Mbps)`;
  }

  return {
    status,
    detail:
      `${mbPerSec} MB/s (${mbps} Mbps) size=${sizeMb}MB ` +
      `ttfb=${result.timing.ttfbMs}ms time=${downloadSec}s${nodeSuffix}${note}`,
    speed: {
      bytes: result.bytes,
      mbPerSec,
      mbps,
      timing: result.timing,
    },
    ...(node ? { node } : {}),
  };
}

export async function runQualityProbes(qualityProbes, options) {
  if (!Array.isArray(qualityProbes) || qualityProbes.length === 0) return [];
  const { proxyUrl, timeoutMs, proxies } = options;
  const results = [];

  for (const spec of qualityProbes) {
    const count = spec.samples ?? 5;
    const expectedStatuses = spec.expect?.status || [200, 204];
    const samples = [];
    for (let i = 0; i < count; i += 1) {
      try {
        const response = await requestViaProxy(proxyUrl, spec.url, {
          timeoutMs: spec.timeoutMs || timeoutMs,
          method: spec.method || "GET",
        });
        const ok = expectedStatuses.includes(response.status);
        samples.push({
          ok,
          status: response.status,
          ttfbMs: response.timing?.ttfbMs,
          totalMs: response.timing?.totalMs,
        });
      } catch (error) {
        samples.push({ ok: false, error: error.message });
      }
    }

    const stats = summarizeLatencySamples(samples);
    const node = resolveProxyNode(proxies, spec.group);
    const evaluated = evaluateQualitySummary(spec, stats, node);
    results.push({
      id: spec.id,
      category: "quality",
      ...evaluated,
    });
  }

  return results;
}

export async function runSpeedTests(speedTests, options) {
  if (!Array.isArray(speedTests) || speedTests.length === 0) return [];
  const { proxyUrl, timeoutMs, proxies } = options;
  const results = [];

  for (const spec of speedTests) {
    const node = resolveProxyNode(proxies, spec.group);
    try {
      const download = await measureDownloadViaProxy(proxyUrl, spec.url, {
        maxBytes: spec.bytes ?? 5 * 1024 * 1024,
        timeoutMs: spec.timeoutMs || Math.max(timeoutMs, 15000),
        useRange: spec.useRange ?? true,
      });
      const evaluated = evaluateSpeedResult(spec, download, node);
      results.push({
        id: spec.id,
        category: "speed",
        ...evaluated,
      });
    } catch (error) {
      results.push({
        id: spec.id,
        category: "speed",
        status: "fail",
        detail: `${error.message}${node ? ` node=${node}` : ""}`,
        ...(node ? { node } : {}),
      });
    }
  }

  return results;
}
