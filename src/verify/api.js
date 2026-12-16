const STATUS = {
  PASS: "pass",
  FAIL: "fail",
  WARN: "warn",
  SKIP: "skip",
};

function makeResult(id, category, status, detail) {
  return { id, category, status, detail };
}

function ruleKey(rule) {
  if (rule.type === "Match") return "Match";
  return `${rule.type}:${rule.payload}`;
}

function groupIsEmpty(group) {
  const all = group?.all;
  if (!Array.isArray(all) || all.length === 0) return true;
  return all.length === 1 && all[0] === "COMPATIBLE";
}

async function fetchJson(controller, path, secret, timeoutMs) {
  const url = `${controller.replace(/\/$/u, "")}${path}`;
  const headers = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: abort.signal });
    if (!response.ok) {
      throw new Error(`${path}: HTTP ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`${path}: timeout after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchProxies(controller, secret, timeoutMs = 5000) {
  const proxies = await fetchJson(controller, "/proxies", secret, timeoutMs);
  return proxies.proxies || {};
}

export async function fetchMihomoState(controller, secret, timeoutMs = 5000) {
  const [version, configs, rules, providers, proxies] = await Promise.all([
    fetchJson(controller, "/version", secret, timeoutMs),
    fetchJson(controller, "/configs", secret, timeoutMs),
    fetchJson(controller, "/rules", secret, timeoutMs),
    fetchJson(controller, "/providers/rules", secret, timeoutMs),
    fetchJson(controller, "/proxies", secret, timeoutMs),
  ]);
  return {
    version,
    configs,
    rules: rules.rules || [],
    ruleProviders: providers.providers || {},
    proxies: proxies.proxies || {},
  };
}

export function checkActiveGroups(proxies, expectations) {
  const allowEmpty = new Set(expectations.allowEmptyGroups || []);
  const degraded = [];
  for (const name of expectations.requiredGroups || []) {
    if (allowEmpty.has(name)) continue;
    const visited = new Set();
    let current = name;
    let allowedEmptyBranch = false;
    while (current && !visited.has(current)) {
      if (allowEmpty.has(current)) {
        allowedEmptyBranch = true;
        break;
      }
      visited.add(current);
      const entry = proxies[current];
      if (!entry || !entry.now) break;
      current = entry.now;
    }
    if (!allowedEmptyBranch && current === "COMPATIBLE") {
      degraded.push(name);
    }
  }
  return makeResult(
    "groups-active",
    "groups",
    degraded.length === 0 ? STATUS.PASS : STATUS.FAIL,
    degraded.length === 0
      ? "no required groups degraded to COMPATIBLE"
      : `degraded=${degraded.join(",")}`,
  );
}

export async function warmupGroups(
  controller,
  secret,
  groups,
  timeoutMs = 12000,
) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const failures = [];
  const stages = new Map();
  for (const group of groups) {
    const stage = group.stage ?? 1;
    if (!stages.has(stage)) stages.set(stage, []);
    stages.get(stage).push(group);
  }
  const orderedStages = [...stages.keys()].sort((a, b) => a - b);

  for (const stage of orderedStages) {
    await Promise.all(
      stages.get(stage).map(async (group) => {
        const query = new URLSearchParams({
          url: group.url,
          timeout: String(group.timeout || 5000),
        });
        const url = `${controller.replace(/\/$/u, "")}/group/${encodeURIComponent(group.name)}/delay?${query}`;
        const headers = {};
        if (secret) headers.Authorization = `Bearer ${secret}`;
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), timeoutMs);
        try {
          const response = await fetch(url, { headers, signal: abort.signal });
          const body = await response.text();
          if (!response.ok) {
            failures.push(`${group.name}: HTTP ${response.status}`);
          } else if (body.includes('"message"')) {
            failures.push(`${group.name}: ${body.slice(0, 120)}`);
          }
        } catch (error) {
          failures.push(
            `${group.name}: ${error.name === "AbortError" ? "timeout" : error.message}`,
          );
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }
  if (failures.length > 0) {
    return { ok: false, detail: failures.join("; ") };
  }
  return { ok: true, detail: `${groups.length} group(s) warmed up` };
}

export function runApiChecks(state, expectations) {
  const results = [];
  const { rules, ruleProviders, proxies, configs } = state;

  results.push(
    makeResult(
      "mihomo-version",
      "api",
      STATUS.PASS,
      `meta=${Boolean(state.version.meta)} version=${state.version.version}`,
    ),
  );

  results.push(
    makeResult(
      "config-mode",
      "api",
      configs.mode === "rule" ? STATUS.PASS : STATUS.FAIL,
      `mode=${configs.mode}`,
    ),
  );

  const missingProviders = [];
  const emptyProviders = [];
  for (const name of expectations.ruleProviders || []) {
    const provider = ruleProviders[name];
    if (!provider) {
      missingProviders.push(name);
    } else if (!provider.ruleCount || provider.ruleCount <= 0) {
      emptyProviders.push(name);
    }
  }
  if (missingProviders.length > 0 || emptyProviders.length > 0) {
    const parts = [];
    if (missingProviders.length)
      parts.push(`missing=${missingProviders.join(",")}`);
    if (emptyProviders.length) parts.push(`empty=${emptyProviders.join(",")}`);
    results.push(
      makeResult("rule-providers", "rules", STATUS.FAIL, parts.join(" ")),
    );
  } else {
    results.push(
      makeResult(
        "rule-providers",
        "rules",
        STATUS.PASS,
        `${(expectations.ruleProviders || []).length} required providers loaded`,
      ),
    );
  }

  const ruleIndices = new Map();
  rules.forEach((rule, index) => {
    const key = ruleKey(rule);
    if (!ruleIndices.has(key)) ruleIndices.set(key, index);
  });

  const orderFailures = [];
  for (const pair of expectations.ruleOrder || []) {
    const beforeIndex = ruleIndices.get(pair.before);
    const afterIndex = ruleIndices.get(pair.after);
    if (beforeIndex === undefined) {
      orderFailures.push(`missing ${pair.before}`);
    } else if (afterIndex === undefined) {
      orderFailures.push(`missing ${pair.after}`);
    } else if (beforeIndex >= afterIndex) {
      orderFailures.push(
        `${pair.before}(${beforeIndex}) >= ${pair.after}(${afterIndex})`,
      );
    }
  }
  results.push(
    makeResult(
      "rule-order",
      "rules",
      orderFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      orderFailures.length === 0
        ? `${(expectations.ruleOrder || []).length} ordering checks passed`
        : orderFailures.join("; "),
    ),
  );

  const lastRule = rules[rules.length - 1];
  results.push(
    makeResult(
      "rule-fallback",
      "rules",
      lastRule?.type === "Match" ? STATUS.PASS : STATUS.FAIL,
      lastRule
        ? `last=${ruleKey(lastRule)} proxy=${lastRule.proxy}`
        : "no rules",
    ),
  );

  const missingGroups = (expectations.requiredGroups || []).filter(
    (name) => !proxies[name],
  );
  results.push(
    makeResult(
      "groups-required",
      "groups",
      missingGroups.length === 0 ? STATUS.PASS : STATUS.FAIL,
      missingGroups.length === 0
        ? `${(expectations.requiredGroups || []).length} groups present`
        : `missing=${missingGroups.join(",")}`,
    ),
  );

  const allowEmpty = new Set(expectations.allowEmptyGroups || []);
  const emptyGroups = [];
  for (const [name, group] of Object.entries(proxies)) {
    if (!group.all) continue;
    if (allowEmpty.has(name)) continue;
    if (groupIsEmpty(group)) emptyGroups.push(name);
  }
  results.push(
    makeResult(
      "groups-nonempty",
      "groups",
      emptyGroups.length === 0 ? STATUS.PASS : STATUS.FAIL,
      emptyGroups.length === 0
        ? "no unexpected empty groups"
        : `empty=${emptyGroups.join(",")}`,
    ),
  );

  const restrictedFailures = [];
  for (const [name, rule] of Object.entries(
    expectations.restrictedGroups || {},
  )) {
    const group = proxies[name];
    if (!group) {
      restrictedFailures.push(`${name}: missing`);
      continue;
    }
    const allowed = new Set(rule.allowed || []);
    const members = group.all || [];
    const badMembers = members.filter((member) => !allowed.has(member));
    if (badMembers.length > 0) {
      restrictedFailures.push(
        `${name}: disallowed members=${badMembers.join(",")}`,
      );
    }
    if (group.now && !allowed.has(group.now)) {
      restrictedFailures.push(`${name}: disallowed now=${group.now}`);
    }
  }
  results.push(
    makeResult(
      "groups-restricted",
      "groups",
      restrictedFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      restrictedFailures.length === 0
        ? `${Object.keys(expectations.restrictedGroups || {}).length} restricted groups valid`
        : restrictedFailures.join("; "),
    ),
  );

  const fallbackFailures = [];
  for (const name of expectations.fallbackGroups || []) {
    const group = proxies[name];
    if (!group) {
      fallbackFailures.push(`${name}: missing`);
    } else if (group.type !== "Fallback") {
      fallbackFailures.push(`${name}: type=${group.type}`);
    } else if ((group.all || [])[0] !== "DIRECT") {
      fallbackFailures.push(`${name}: first=${(group.all || [])[0]}`);
    }
  }
  results.push(
    makeResult(
      "groups-direct-first",
      "groups",
      fallbackFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      fallbackFailures.length === 0
        ? `${(expectations.fallbackGroups || []).length} fallback groups prefer DIRECT`
        : fallbackFailures.join("; "),
    ),
  );

  const proxyFirstFailures = [];
  for (const name of expectations.proxyFirstFallbackGroups || []) {
    const group = proxies[name];
    if (!group) {
      proxyFirstFailures.push(`${name}: missing`);
    } else if (group.type !== "Fallback") {
      proxyFirstFailures.push(`${name}: type=${group.type}`);
    } else if ((group.all || [])[0] !== "🎯 节点选择") {
      proxyFirstFailures.push(`${name}: first=${(group.all || [])[0]}`);
    }
  }
  results.push(
    makeResult(
      "groups-proxy-first",
      "groups",
      proxyFirstFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      proxyFirstFailures.length === 0
        ? `${(expectations.proxyFirstFallbackGroups || []).length} fallback groups prefer proxy`
        : proxyFirstFailures.join("; "),
    ),
  );

  const autoFailures = [];
  for (const name of expectations.autoGroups || []) {
    const group = proxies[name];
    if (!group) {
      autoFailures.push(`${name}: missing`);
    } else if (group.type !== "URLTest") {
      autoFailures.push(`${name}: type=${group.type}`);
    } else if ((group.all || []).length < 2) {
      autoFailures.push(`${name}: members=${(group.all || []).length}`);
    }
  }
  results.push(
    makeResult(
      "groups-auto",
      "groups",
      autoFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      autoFailures.length === 0
        ? `${(expectations.autoGroups || []).length} auto groups valid`
        : autoFailures.join("; "),
    ),
  );

  const serviceFallbackFailures = [];
  for (const [name, expectedMembers] of Object.entries(
    expectations.serviceFallbackGroups || {},
  )) {
    const group = proxies[name];
    if (!group) {
      serviceFallbackFailures.push(`${name}: missing`);
    } else if (group.type !== "Fallback") {
      serviceFallbackFailures.push(`${name}: type=${group.type}`);
    } else if (
      JSON.stringify(group.all || []) !== JSON.stringify(expectedMembers)
    ) {
      serviceFallbackFailures.push(
        `${name}: members=${(group.all || []).join(",")} expected=${expectedMembers.join(",")}`,
      );
    }
  }
  results.push(
    makeResult(
      "groups-service-fallback",
      "groups",
      serviceFallbackFailures.length === 0 ? STATUS.PASS : STATUS.FAIL,
      serviceFallbackFailures.length === 0
        ? `${Object.keys(expectations.serviceFallbackGroups || {}).length} service fallback groups valid`
        : serviceFallbackFailures.join("; "),
    ),
  );

  return results;
}
