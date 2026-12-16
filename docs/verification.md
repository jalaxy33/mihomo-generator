# Verification

`bin/verify-config` checks a running mihomo instance against fixed expectations in
`checks/verify.json`.

## Usage

```sh
node bin/verify-config
node bin/verify-config --offline
node bin/verify-config --quality
node bin/verify-config --deep
node bin/verify-config --json
```

Options:

- `--controller URL`: mihomo external-controller (default `MIHOMO_CONTROLLER` or `http://127.0.0.1:9090`)
- `--secret VALUE`: controller secret (default `MIHOMO_SECRET` or empty)
- `--proxy URL`: mixed-port proxy for egress probes (default `MIHOMO_PROXY` or `http://127.0.0.1:7890`)
- `--checks FILE`: expectation/probe file (default `checks/verify.json`)
- `--offline`: skip egress probes; run API/rule/group checks only
- `--quality`: run multi-sample latency/jitter checks (`qualityProbes`) and download throughput tests (`speedTests`)
- `--deep`: query ip-api.com, with ipwho.is fallback, for exit IP details
- `--json`: print machine-readable report
- `--timeout MS`: per-request timeout (default 8000)

Exit code is non-zero when any check has status `fail`; `warn` and `skip` do not
fail the run.

## What is checked

- Rule providers are loaded and non-empty
- Rule ordering invariants from `checks/verify.json`
- Required groups exist, no unexpected empty groups, and no active group degraded to `COMPATIBLE`
- Restricted service groups only contain allowed regions/members
- Direct-first fallback groups put `DIRECT` first
- Egress probes through the mixed-port proxy (concurrently warming up `warmupGroups` first, then running probes with bounded concurrency), reporting `ttfb`/`total` timing and warning on retries or slow responses (`probeWarnMs`):
  - AI: Cloudflare trace on `chatgpt.com`, `claude.ai`, `api.openai.com`; Google/Antigravity reachability (`antigravity.google`, `aistudio.google.com`, `gemini.google.com`, `generativelanguage.googleapis.com`, `jules.google.com`, `notebooklm.google.com`)
  - Streaming: Netflix redirect region, YouTube/Disney+ reachability
  - Telegram, GitHub, developer services, Steam, Apple, Microsoft health endpoints
- With `--quality`:
  - Multi-sample latency/jitter/loss probes across core service paths (`qualityProbes`), with resolved exit node
  - Streaming download throughput tests (`speedTests`) for proxy egress and direct baseline (consumes ~10 MB total)

The probe file is the source of truth; update `checks/verify.json` when the
supported regions or probe URLs change. External IP lookup in `--deep` is
informational and treats third-party failures as warnings.

## Manual checks not covered

DNS/WebRTC leak tests and account-level risk checks require a browser or service
login and are intentionally outside the automated command.
