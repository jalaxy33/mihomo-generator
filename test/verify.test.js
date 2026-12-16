import assert from "node:assert/strict";
import test from "node:test";
import { checkActiveGroups } from "../src/verify/api.js";
import {
  evaluateProbe,
  parseCloudflareTrace,
  parseNetflixRegion,
} from "../src/verify/probes.js";
import {
  evaluateQualitySummary,
  evaluateSpeedResult,
  resolveProxyNode,
  summarizeLatencySamples,
} from "../src/verify/quality.js";

test("parses Cloudflare trace and validates allowed location", () => {
  const body = "fl=abc\nh=chatgpt.com\nip=203.0.113.10\nloc=US\ncolo=SJC\n";
  assert.deepEqual(parseCloudflareTrace(body), {
    fl: "abc",
    h: "chatgpt.com",
    ip: "203.0.113.10",
    loc: "US",
    colo: "SJC",
  });
  const ok = evaluateProbe(
    { type: "cloudflare-trace", expect: { status: [200], loc: ["US", "JP"] } },
    { status: 200, headers: {}, body },
  );
  assert.equal(ok.status, "pass");
  assert.equal(ok.exitIp, "203.0.113.10");

  const bad = evaluateProbe(
    { type: "cloudflare-trace", expect: { status: [200], loc: ["US"] } },
    { status: 200, headers: {}, body: body.replace("loc=US", "loc=HK") },
  );
  assert.equal(bad.status, "fail");
});

test("parses Netflix region redirect and rejects disallowed regions", () => {
  const headers = { location: "https://www.netflix.com/hk-en/" };
  assert.equal(parseNetflixRegion(headers), "HK");
  const ok = evaluateProbe(
    { type: "netflix-region", expect: { status: [302], regions: ["hk", "us"] } },
    { status: 302, headers, body: "" },
  );
  assert.equal(ok.status, "pass");
  assert.equal(ok.region, "HK");

  const bad = evaluateProbe(
    { type: "netflix-region", expect: { status: [302], regions: ["us"] } },
    { status: 302, headers, body: "" },
  );
  assert.equal(bad.status, "fail");

  const usDirect = evaluateProbe(
    {
      type: "netflix-region",
      expect: { status: [200, 302], regions: ["hk", "us"] },
    },
    {
      status: 200,
      headers: { "x-originating-url": "http://www.netflix.com/" },
      body: "<title>Netflix - Watch TV Shows Online</title>",
    },
  );
  assert.equal(usDirect.status, "pass");
  assert.equal(usDirect.region, "US");
});

test("flags required groups degraded to COMPATIBLE while ignoring allowEmptyGroups", () => {
  const proxies = {
    ProxySelect: { now: "Fastest" },
    Fastest: { now: "COMPATIBLE" },
    KR: { now: "KR-Auto" },
    "KR-Auto": { now: "COMPATIBLE" },
    AI: { now: "US-1" },
    "US-1": {},
  };
  const result = checkActiveGroups(proxies, {
    requiredGroups: ["ProxySelect", "Fastest", "KR", "AI"],
    allowEmptyGroups: ["KR-Auto"],
  });
  assert.equal(result.status, "fail");
  assert.match(result.detail, /ProxySelect/u);
  assert.match(result.detail, /Fastest/u);
  assert.doesNotMatch(result.detail, /KR/u);
});

test("warns on slow probes or retried probes without failing status check", () => {
  const fast = evaluateProbe(
    { type: "http", expect: { status: [200] } },
    {
      status: 200,
      headers: {},
      body: "",
      timing: { connectMs: 40, tlsMs: 60, ttfbMs: 180, totalMs: 200 },
    },
    { attempts: 1, defaultWarnMs: 2000 },
  );
  assert.equal(fast.status, "pass");
  assert.match(fast.detail, /ttfb=180ms total=200ms/u);

  const slow = evaluateProbe(
    { type: "http", expect: { status: [200] }, warnMs: 500 },
    {
      status: 200,
      headers: {},
      body: "",
      timing: { connectMs: 100, tlsMs: 200, ttfbMs: 750, totalMs: 800 },
    },
    { attempts: 1, defaultWarnMs: 2000 },
  );
  assert.equal(slow.status, "warn");
  assert.match(slow.detail, /slow: ttfb>500ms/u);

  const retried = evaluateProbe(
    { type: "http", expect: { status: [200] } },
    {
      status: 200,
      headers: {},
      body: "",
      timing: { connectMs: 50, tlsMs: 50, ttfbMs: 200, totalMs: 220 },
    },
    { attempts: 2, defaultWarnMs: 2000 },
  );
  assert.equal(retried.status, "warn");
  assert.match(retried.detail, /retries=1/u);
});

test("summarizes latency samples and evaluates loss, p50, and jitter thresholds", () => {
  const stats = summarizeLatencySamples([
    { ok: true, ttfbMs: 100 },
    { ok: true, ttfbMs: 200 },
    { ok: false, error: "timeout" },
    { ok: true, ttfbMs: 120 },
    { ok: true, ttfbMs: 420 },
  ]);
  assert.deepEqual(stats, {
    total: 5,
    succeeded: 4,
    failed: 1,
    lossPct: 20,
    minMs: 100,
    p50Ms: 120,
    p95Ms: 420,
    maxMs: 420,
    jitterMs: 160,
  });

  const warn = evaluateQualitySummary(
    { warnP50Ms: 500, warnJitterMs: 100, failLossPct: 40 },
    stats,
    "CN2-HK-3",
  );
  assert.equal(warn.status, "warn");
  assert.match(warn.detail, /loss=1\/5\(20%\)/u);
  assert.match(warn.detail, /jitter>100ms/u);
  assert.match(warn.detail, /node=CN2-HK-3/u);

  const fail = evaluateQualitySummary(
    { warnP50Ms: 500, warnJitterMs: 100, failLossPct: 10 },
    stats,
  );
  assert.equal(fail.status, "fail");
  assert.match(fail.detail, /loss>10%/u);
});

test("evaluates download speed thresholds and resolves nested proxy nodes safely", () => {
  const base = {
    status: 206,
    bytes: 5 * 1024 * 1024,
    mbPerSec: 2.5,
    mbps: 20,
    timing: { ttfbMs: 300, downloadMs: 2000, totalMs: 2300 },
  };
  assert.equal(
    evaluateSpeedResult({ warnMbps: 10, failMbps: 1 }, base, "CN2-SG-1").status,
    "pass",
  );
  assert.equal(
    evaluateSpeedResult(
      { warnMbps: 10, failMbps: 1 },
      { ...base, mbPerSec: 0.5, mbps: 4 },
    ).status,
    "warn",
  );
  assert.equal(
    evaluateSpeedResult(
      { warnMbps: 10, failMbps: 1 },
      { ...base, mbPerSec: 0.05, mbps: 0.4 },
    ).status,
    "fail",
  );

  const proxies = {
    A: { now: "B" },
    B: { now: "CN2-SG-1" },
    "CN2-SG-1": {},
    Loop1: { now: "Loop2" },
    Loop2: { now: "Loop1" },
  };
  assert.equal(resolveProxyNode(proxies, "A"), "CN2-SG-1");
  assert.equal(resolveProxyNode(proxies, "DIRECT"), "DIRECT");
  assert.equal(resolveProxyNode(proxies, "Loop1"), "Loop1");
});
