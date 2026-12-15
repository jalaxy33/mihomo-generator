import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "generate-config.js",
);
const MARKER = "  # __PROXY_PROVIDERS__";

function makeWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mihomo-template-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    templatePath: path.join(dir, "config.template.yaml"),
    subscriptionsPath: path.join(dir, "subscriptions.json"),
    outputPath: path.join(dir, "config.yaml"),
  };
}

function runGenerator(workspace, extraArgs = []) {
  return spawnSync(
    process.execPath,
    [
      SCRIPT,
      "-t",
      workspace.templatePath,
      "-s",
      workspace.subscriptionsPath,
      "-o",
      workspace.outputPath,
      ...extraArgs,
    ],
    { encoding: "utf8" },
  );
}

function runInteractive(workspace, input) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: workspace.dir,
    encoding: "utf8",
    input,
  });
}

test("renders providers from JSON and keeps template content", (t) => {
  const workspace = makeWorkspace(t);
  fs.writeFileSync(
    workspace.templatePath,
    `# head\nproxy-providers:\n${MARKER}\n# tail\n`,
  );
  fs.writeFileSync(
    workspace.subscriptionsPath,
    JSON.stringify({
      airport1: "https://example.com/sub?token=a",
      "机场A": "https://example.net/sub2",
    }),
  );

  const result = runGenerator(workspace);
  assert.equal(result.status, 0, result.stderr);

  const output = fs.readFileSync(workspace.outputPath, "utf8");
  assert.match(output, /^# head\nproxy-providers:\n/u);
  assert.match(output, /# tail\n$/u);
  assert.match(output, /  "airport1":\n    <<: \*p\n    url: "https:\/\/example\.com\/sub\?token=a"\n    path: "\.\/proxy_providers\/provider1\.yaml"/u);
  assert.match(output, /  "机场A":\n    <<: \*p\n    url: "https:\/\/example\.net\/sub2"\n    path: "\.\/proxy_providers\/provider2\.yaml"/u);
  assert.doesNotMatch(output, /__PROXY_PROVIDERS__/u);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(workspace.outputPath).mode & 0o777, 0o600);
  }
});

test("requires exactly one provider placeholder in the template", (t) => {
  const workspace = makeWorkspace(t);
  fs.writeFileSync(workspace.subscriptionsPath, '{"a": "https://example.com/sub"}');

  for (const template of ["proxy-providers:\n", `proxy-providers:\n${MARKER}\n${MARKER}\n`]) {
    fs.writeFileSync(workspace.templatePath, template);
    const result = runGenerator(workspace);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /exactly one/u);
  }
});

test("reports invalid subscriptions without overwriting existing output", (t) => {
  const workspace = makeWorkspace(t);
  fs.writeFileSync(workspace.templatePath, `proxy-providers:\n${MARKER}\n`);
  fs.writeFileSync(workspace.outputPath, "keep\n");

  const cases = [
    ["{", /invalid JSON/u],
    ["[]", /must be an object/u],
    ["{}", /no providers/u],
    ['{"bad name": "https://example.com/sub"}', /invalid provider name/u],
    ['{"a": "https://example.com/sub?x=1 2"}', /invalid URL/u],
  ];

  for (const [content, expected] of cases) {
    fs.writeFileSync(workspace.subscriptionsPath, content);
    const result = runGenerator(workspace);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(fs.readFileSync(workspace.outputPath, "utf8"), "keep\n");
  }
});

test("no-argument mode writes only config.yaml in the current directory by default", (t) => {
  const workspace = makeWorkspace(t);
  const input = ["airport1", "https://example.com/sub", "", "", ""].join("\n") + "\n";
  const result = runInteractive(workspace, input);

  assert.equal(result.status, 0, result.stderr);
  const outputPath = path.join(workspace.dir, "config.yaml");
  assert.ok(fs.existsSync(outputPath));
  assert.equal(fs.existsSync(path.join(workspace.dir, "subscriptions.json")), false);
  assert.match(fs.readFileSync(outputPath, "utf8"), /  "airport1":/u);
});

test("interactive mode can change output path and save subscriptions.json", (t) => {
  const workspace = makeWorkspace(t);
  const input =
    ["airport1", "https://example.com/sub", "", "out/custom.yaml", "y"].join("\n") +
    "\n";
  const result = runInteractive(workspace, input);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(workspace.dir, "out", "custom.yaml")));
  assert.equal(fs.existsSync(path.join(workspace.dir, "config.yaml")), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(workspace.dir, "subscriptions.json"), "utf8")),
    { airport1: "https://example.com/sub" },
  );
});
