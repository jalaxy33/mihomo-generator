const INVALID_VALUE = /[\s\u0000-\u001f\u007f"\\|]/u;

function fail(message) {
  throw new Error(message);
}

function validateValue(label, value) {
  if (typeof value !== "string") fail(`${label} must be a string`);
  if (value.length === 0) fail(`empty ${label}`);
  if (INVALID_VALUE.test(value)) {
    fail(
      `invalid ${label}: whitespace, quotes, backslashes, control characters, and | are not allowed`,
    );
  }
}

export function validateProvider(name, url) {
  validateValue(`provider name "${name}"`, name);
  validateValue(`URL for provider "${name}"`, url);
}

export function parseProviders(text, sourcePath = "subscriptions.json") {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON in ${sourcePath}: ${error.message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail("subscriptions JSON must be an object mapping names to URLs");
  }

  const entries = Object.entries(data);
  if (entries.length === 0) fail("no providers defined in subscriptions JSON");

  return entries.map(([name, url], index) => {
    validateProvider(name, url);
    return {
      name,
      url,
      path: `./proxy_providers/provider${index + 1}.yaml`,
    };
  });
}
