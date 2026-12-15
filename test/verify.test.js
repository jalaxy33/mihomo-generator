import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateProbe,
  parseCloudflareTrace,
  parseNetflixRegion,
} from "../src/verify/probes.js";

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
});
