import { requestViaProxy } from "./http.js";

export function parseCloudflareTrace(body) {
  const fields = {};
  for (const line of String(body).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    fields[trimmed.slice(0, index)] = trimmed.slice(index + 1);
  }
  return fields;
}

export function parseNetflixRegion(headers, status, body = "") {
  const location = headers?.location;
  if (location) {
    try {
      const url = new URL(location, "https://www.netflix.com");
      const match = url.pathname.match(/^\/([a-z]{2})(?:-[a-z]{2})?\/?$/iu);
      return match ? match[1].toUpperCase() : null;
    } catch {
      return null;
    }
  }
  // US egress serves the root homepage directly as HTTP 200 without a country redirect.
  if (status === 200) {
    const origin = headers?.["x-originating-url"] || "";
    const isRootOrigin = /^https?:\/\/www\.netflix\.com\/?$/iu.test(origin);
    if (isRootOrigin && (!body || body.includes("Netflix"))) {
      return "US";
    }
  }
  return null;
}

function applyTimingAndRetries(probe, result, response, meta = {}) {
  const timing = response?.timing;
  const attempts = meta.attempts ?? 1;
  const retries = Math.max(0, attempts - 1);
  const parts = [];
  if (timing) {
    parts.push(`ttfb=${timing.ttfbMs}ms`, `total=${timing.totalMs}ms`);
  }
  if (retries > 0) {
    parts.push(`retries=${retries}`);
  }

  let status = result.status;
  const warnings = [];
  if (status === "pass") {
    const warnMs =
      probe.warnMs ??
      meta.warnMsByCategory?.[probe.category] ??
      meta.defaultWarnMs;
    if (
      timing &&
      typeof warnMs === "number" &&
      warnMs > 0 &&
      timing.ttfbMs > warnMs
    ) {
      warnings.push(`slow: ttfb>${warnMs}ms`);
    }
    if (retries > 0) {
      warnings.push(`retried=${retries}`);
    }
    if (warnings.length > 0) {
      status = "warn";
    }
  }

  const suffix = [
    parts.length > 0 ? parts.join(" ") : "",
    warnings.length > 0 ? `(${warnings.join("; ")})` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    ...result,
    status,
    detail: suffix ? `${result.detail} ${suffix}` : result.detail,
    ...(timing ? { timing } : {}),
    ...(attempts > 1 ? { attempts } : {}),
  };
}

export function evaluateProbe(probe, response, meta = {}) {
  const expected = probe.expect || {};
  const finalize = (result) =>
    applyTimingAndRetries(probe, result, response, meta);
  if (
    Array.isArray(expected.status) &&
    !expected.status.includes(response.status)
  ) {
    return finalize({
      status: "fail",
      detail: `status=${response.status}, expected=${expected.status.join("/")}`,
    });
  }

  if (probe.type === "cloudflare-trace") {
    const trace = parseCloudflareTrace(response.body);
    if (!trace.ip || !trace.loc) {
      return finalize({
        status: "fail",
        detail: `missing trace fields (status=${response.status})`,
      });
    }
    const allowed = expected.loc || [];
    if (allowed.length > 0 && !allowed.includes(trace.loc)) {
      return finalize({
        status: "fail",
        detail: `loc=${trace.loc}, expected=${allowed.join("/")}, ip=${trace.ip}, colo=${trace.colo || "-"}`,
        exitIp: trace.ip,
        loc: trace.loc,
      });
    }
    return finalize({
      status: "pass",
      detail: `loc=${trace.loc} colo=${trace.colo || "-"} ip=${trace.ip}`,
      exitIp: trace.ip,
      loc: trace.loc,
    });
  }

  if (probe.type === "netflix-region") {
    const region = parseNetflixRegion(
      response.headers,
      response.status,
      response.body,
    );
    if (!region) {
      return finalize({
        status: "fail",
        detail: `no region in redirect location=${response.headers?.location || "-"} (status=${response.status})`,
      });
    }
    const allowed = (expected.regions || []).map((item) => item.toUpperCase());
    if (allowed.length > 0 && !allowed.includes(region)) {
      return finalize({
        status: "fail",
        detail: `region=${region}, expected=${allowed.join("/")}`,
        region,
      });
    }
    const locationPart = response.headers?.location
      ? ` location=${response.headers.location}`
      : ` status=${response.status}`;
    return finalize({
      status: "pass",
      detail: `region=${region}${locationPart}`,
      region,
    });
  }

  if (expected.locationIncludes) {
    const location = response.headers?.location || "";
    if (!location.includes(expected.locationIncludes)) {
      return finalize({
        status: "fail",
        detail: `location=${location || "-"}, expected includes ${expected.locationIncludes}`,
      });
    }
  }

  if (expected.bodyIncludes) {
    const needles = Array.isArray(expected.bodyIncludes)
      ? expected.bodyIncludes
      : [expected.bodyIncludes];
    const missing = needles.filter((needle) => !response.body.includes(needle));
    if (missing.length > 0) {
      return finalize({
        status: "fail",
        detail: `body missing: ${missing.join(",")}`,
      });
    }
  }

  const location = response.headers?.location
    ? ` location=${response.headers.location}`
    : "";
  return finalize({
    status: "pass",
    detail: `status=${response.status}${location}`,
  });
}

async function runSingleProbe(probe, options) {
  const { proxyUrl, timeoutMs, defaultWarnMs, warnMsByCategory } = options;
  const maxAttempts = 1 + (probe.retries ?? 1);
  let lastError;
  let response;
  let attempts = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    attempts += 1;
    try {
      response = await requestViaProxy(proxyUrl, probe.url, {
        timeoutMs,
        method: probe.method || "GET",
      });
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!response) {
    return {
      id: probe.id,
      category: probe.category || "egress",
      status: "fail",
      detail: `${lastError?.message || "request failed"} (attempts=${attempts})`,
      attempts,
    };
  }
  const evaluated = evaluateProbe(probe, response, {
    attempts,
    defaultWarnMs,
    warnMsByCategory,
  });
  return {
    id: probe.id,
    category: probe.category || "egress",
    ...evaluated,
  };
}

export async function runProbes(probes, options) {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const results = new Array(probes.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < probes.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await runSingleProbe(probes[current], options);
    }
  }

  const workerCount = Math.min(concurrency, probes.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function lookupIpApi(proxyUrl, ip, timeoutMs) {
  const fields =
    "status,message,country,countryCode,regionName,city,isp,org,as,proxy,hosting,query";
  const url = `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${fields}`;
  const response = await requestViaProxy(proxyUrl, url, { timeoutMs });
  if (response.status !== 200) {
    throw new Error(`ip-api status=${response.status}`);
  }
  const data = JSON.parse(response.body);
  if (data.status !== "success") {
    throw new Error(data.message || "ip-api lookup failed");
  }
  return {
    source: "ip-api.com",
    ip: data.query || ip,
    countryCode: data.countryCode,
    country: data.country,
    region: data.regionName,
    city: data.city,
    org: data.org || data.isp,
    asn: data.as,
    proxy: data.proxy,
    hosting: data.hosting,
  };
}

async function lookupIpWho(proxyUrl, ip, timeoutMs) {
  const url = `https://ipwho.is/${encodeURIComponent(ip)}`;
  const response = await requestViaProxy(proxyUrl, url, { timeoutMs });
  if (response.status !== 200) {
    throw new Error(`ipwho.is status=${response.status}`);
  }
  const data = JSON.parse(response.body);
  if (!data.success) {
    throw new Error(data.message || "ipwho.is lookup failed");
  }
  return {
    source: "ipwho.is",
    ip: data.ip || ip,
    countryCode: data.country_code,
    country: data.country,
    region: data.region,
    city: data.city,
    org: data.connection?.org || data.connection?.isp,
    asn: data.connection?.asn ? `AS${data.connection.asn}` : undefined,
    proxy: undefined,
    hosting: undefined,
  };
}

export async function lookupIpInfo(proxyUrl, ip, timeoutMs) {
  try {
    return await lookupIpApi(proxyUrl, ip, timeoutMs);
  } catch (primaryError) {
    try {
      return await lookupIpWho(proxyUrl, ip, timeoutMs);
    } catch (secondaryError) {
      throw new Error(
        `ip-api: ${primaryError.message}; ipwho.is: ${secondaryError.message}`,
      );
    }
  }
}
