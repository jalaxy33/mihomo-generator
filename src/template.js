export const MARKER = "  # __PROXY_PROVIDERS__";

function fail(message) {
  throw new Error(message);
}

function buildProviderBlock(providers) {
  return providers
    .map(
      (provider) =>
        `  "${provider.name}":\n` +
        `    <<: *p\n` +
        `    url: "${provider.url}"\n` +
        `    path: "${provider.path}"`,
    )
    .join("\n");
}

export function renderTemplate(templateText, providers) {
  const normalized = templateText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const markerCount = lines.filter((line) => line === MARKER).length;
  if (markerCount !== 1) {
    fail(
      `template must contain exactly one '${MARKER}' line (found ${markerCount})`,
    );
  }

  const blockLines = buildProviderBlock(providers).split("\n");
  const result = [];
  for (const line of lines) {
    if (line === MARKER) {
      result.push(...blockLines);
    } else {
      result.push(line);
    }
  }

  const output = result.join("\n");
  if (output.includes("__PROXY_PROVIDERS__")) {
    fail("generated config still contains __PROXY_PROVIDERS__");
  }
  return output;
}
