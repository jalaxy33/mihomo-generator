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

export function parseNetflixRegion(headers) {
  const location = headers?.location;
  if (!location) return null;
  try {
    const url = new URL(location, "https://www.netflix.com");
    const match = url.pathname.match(/^\/([a-z]{2})(?:-[a-z]{2})?\/?$/iu);
    return match ? match[1].toUpperCase() : null;
  } catch {
    return null;
  }
}

export function evaluateProbe(probe, response) {
  const expected = probe.expect || {};
  if (
    Array.isArray(expected.status) &&
    !expected.status.includes(response.status)
  ) {
    return {
      status: "fail",
      detail: `status=${response.status}, expected=${expected.status.join("/")}`,
    };
  }

  if (probe.type === "cloudflare-trace") {
    const trace = parseCloudflareTrace(response.body);
    if (!trace.ip || !trace.loc) {
      return {
        status: "fail",
        detail: `missing trace fields (status=${response.status})`,
      };
    }
    const allowed = expected.loc || [];
    if (allowed.length > 0 && !allowed.includes(trace.loc)) {
      return {
        status: "fail",
        detail: `loc=${trace.loc}, expected=${allowed.join("/")}, ip=${trace.ip}, colo=${trace.colo || "-"}`,
        exitIp: trace.ip,
        loc: trace.loc,
      };
    }
    return {
      status: "pass",
      detail: `loc=${trace.loc} colo=${trace.colo || "-"} ip=${trace.ip}`,
      exitIp: trace.ip,
      loc: trace.loc,
    };
  }

  if (probe.type === "netflix-region") {
    const region = parseNetflixRegion(response.headers);
    if (!region) {
      return {
        status: "fail",
        detail: `no region in redirect location=${response.headers?.location || "-"}`,
      };
    }
    const allowed = (expected.regions || []).map((item) => item.toUpperCase());
    if (allowed.length > 0 && !allowed.includes(region)) {
      return {
        status: "fail",
        detail: `region=${region}, expected=${allowed.join("/")}`,
        region,
      };
    }
    return {
      status: "pass",
      detail: `region=${region} location=${response.headers?.location || "-"}`,
      region,
    };
  }

  if (expected.locationIncludes) {
    const location = response.headers?.location || "";
    if (!location.includes(expected.locationIncludes)) {
      return {
        status: "fail",
        detail: `location=${location || "-"}, expected includes ${expected.locationIncludes}`,
      };
    }
  }

  if (expected.bodyIncludes) {
    const needles = Array.isArray(expected.bodyIncludes)
      ? expected.bodyIncludes
      : [expected.bodyIncludes];
    const missing = needles.filter((needle) => !response.body.includes(needle));
    if (missing.length > 0) {
      return {
        status: "fail",
        detail: `body missing: ${missing.join(",")}`,
      };
    }
  }

  const location = response.headers?.location
    ? ` location=${response.headers.location}`
    : "";
  return {
    status: "pass",
    detail: `status=${response.status}${location}`,
  };
}

export async function runProbes(probes, options) {
  const { proxyUrl, timeoutMs } = options;
  const results = [];
  for (const probe of probes) {
    const maxAttempts = 1 + (probe.retries ?? 1);
    let lastError;
    let response;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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
      results.push({
        id: probe.id,
        category: probe.category || "egress",
        status: "fail",
        detail: lastError?.message || "request failed",
      });
      continue;
    }
    const evaluated = evaluateProbe(probe, response);
    results.push({
      id: probe.id,
      category: probe.category || "egress",
      ...evaluated,
    });
  }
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
