import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { colors } from "./colors.js";
import { parseProviders, validateProvider } from "./subscriptions.js";
import { renderTemplate } from "./template.js";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function usage() {
  return `Usage: node bin/generate-config [options]

With no arguments, runs interactively and writes config.yaml to the current
directory. It asks whether to save subscriptions.json (default: no) and whether
to change the output path.

Options:
  -t FILE        Template file (default: templates/config.template.yaml in package)
  -s FILE        Subscriptions JSON file (default: subscriptions.json in current directory)
  -o FILE        Output file (default: config.yaml in current directory)
  --check        Validate generated config with mihomo -t before writing
  -h, --help     Show this help

subscriptions.json maps provider names to subscription URLs:

  {
    "airport1": "https://example.com/subscription?token=...",
    "机场A": "https://example.com/subscription2?token=..."
  }

Provider data files are written under ./proxy_providers/.
`;
}

function fail(message) {
  throw new Error(message);
}

function reportError(message) {
  console.error(`${colors.red(colors.bold("Error:"))} ${message}`);
}

function parseArgs(argv) {
  const options = {
    template: path.join(PROJECT_ROOT, "templates", "config.template.yaml"),
    subscriptions: path.resolve(process.cwd(), "subscriptions.json"),
    output: path.resolve(process.cwd(), "config.yaml"),
    check: false,
    help: false,
    interactive: argv.length === 0,
  };

  const resolveUserPath = (value) => path.resolve(process.cwd(), value);
  const takeValue = (index, flag) => {
    if (index + 1 >= argv.length) fail(`${flag} requires a file`);
    return argv[index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-t") {
      options.template = resolveUserPath(takeValue(i, "-t"));
      i += 1;
    } else if (arg === "-s") {
      options.subscriptions = resolveUserPath(takeValue(i, "-s"));
      i += 1;
    } else if (arg === "-o") {
      options.output = resolveUserPath(takeValue(i, "-o"));
      i += 1;
    } else if (arg === "--check") {
      options.check = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }
  return options;
}

function readUtf8(filePath, label) {
  if (!fs.existsSync(filePath)) {
    fail(`${label} not found: ${filePath}`);
  }
  let text = fs.readFileSync(filePath, "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function createPrompter() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const queuedLines = [];
  const waiters = [];
  let closed = false;

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      waiters.shift()(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()(null);
  });

  return {
    ask(prompt) {
      process.stdout.write(prompt);
      if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      rl.close();
    },
  };
}

function writeSubscriptionsFile(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(entries, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
}

async function runInteractive(options) {
  const prompt = createPrompter();
  const entries = {};
  let outputPath = options.output;
  try {
    console.log(colors.bold(colors.cyan("mihomo-generator")));
    console.log(
      colors.dim("Enter subscriptions; leave the name blank to finish."),
    );
    console.log();
    while (true) {
      const index = Object.keys(entries).length + 1;
      const rawName = await prompt.ask(
        `${colors.bold(colors.cyan(`Provider ${index} name`))} ${colors.dim("(blank to finish)")}: `,
      );
      const name = (rawName ?? "").trim();
      if (name === "") break;
      const rawUrl = await prompt.ask(
        `${colors.bold(colors.cyan("Subscription URL"))}: `,
      );
      const url = (rawUrl ?? "").trim();
      try {
        validateProvider(name, url);
      } catch (error) {
        reportError(error.message);
        continue;
      }
      entries[name] = url;
      console.log(`  ${colors.green("✓")} Added ${colors.bold(name)}`);
    }

    if (Object.keys(entries).length === 0) {
      fail("no providers defined in subscriptions JSON");
    }

    console.log();
    console.log(colors.dim(`Configured: ${Object.keys(entries).join(", ")}`));
    console.log();
    const rawOutput = await prompt.ask(
      `${colors.bold(colors.cyan("Output path"))} ${colors.dim(`[${options.output}]`)} ${colors.dim("(Enter to keep)")}: `,
    );
    const trimmedOutput = (rawOutput ?? "").trim();
    if (trimmedOutput !== "") {
      outputPath = path.resolve(process.cwd(), trimmedOutput);
    }

    const rawSave = await prompt.ask(
      `${colors.bold(colors.cyan("Save subscriptions.json?"))} ${colors.dim("[y/N]")}: `,
    );
    const saveJson = /^y(es)?$/iu.test((rawSave ?? "").trim());
    if (saveJson) {
      if (fs.existsSync(options.subscriptions)) {
        const rawOverwrite = await prompt.ask(
          `${colors.yellow("File exists:")} ${options.subscriptions} ${colors.bold("Overwrite?")} ${colors.dim("[y/N]")}: `,
        );
        if (/^y(es)?$/iu.test((rawOverwrite ?? "").trim())) {
          writeSubscriptionsFile(options.subscriptions, entries);
          console.log(
            `${colors.green("✓")} Wrote ${colors.bold(options.subscriptions)}`,
          );
        } else {
          console.log(colors.dim("Not saving subscriptions.json"));
        }
      } else {
        writeSubscriptionsFile(options.subscriptions, entries);
        console.log(
          `${colors.green("✓")} Wrote ${colors.bold(options.subscriptions)}`,
        );
      }
    }
  } finally {
    prompt.close();
  }

  return {
    providers: parseProviders(JSON.stringify(entries), "interactive input"),
    outputPath,
  };
}

function runCheck(configPath) {
  const mihomoBin = process.env.MIHOMO || "mihomo";
  const result = spawnSync(mihomoBin, ["-t", "-f", configPath], {
    encoding: "utf8",
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      fail(
        `mihomo binary not found: ${mihomoBin} (set MIHOMO=/path/to/mihomo)`,
      );
    }
    fail(`failed to run mihomo: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.stdout) process.stderr.write(result.stdout);
    fail("mihomo -t failed");
  }
}

function writeAtomically(outputPath, content) {
  const outputDir = path.dirname(outputPath);
  fs.mkdirSync(outputDir, { recursive: true });
  const tmpPath = path.join(
    outputDir,
    `.${path.basename(outputPath)}.tmp-${process.pid}-${Date.now()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(tmpPath, 0o600);
    return tmpPath;
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function replaceFile(tmpPath, outputPath) {
  try {
    fs.renameSync(tmpPath, outputPath);
  } catch (error) {
    if (error.code === "EEXIST" || error.code === "EPERM") {
      fs.rmSync(outputPath, { force: true });
      fs.renameSync(tmpPath, outputPath);
    } else {
      throw error;
    }
  }
}

export async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    reportError(error.message);
    console.error(usage());
    process.exit(1);
  }

  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  let tmpPath;
  try {
    const templateText = readUtf8(options.template, "template");
    let providers;
    let outputPath = options.output;

    if (options.interactive) {
      const result = await runInteractive(options);
      providers = result.providers;
      outputPath = result.outputPath;
    } else {
      const subscriptionsText = readUtf8(
        options.subscriptions,
        "subscriptions file",
      );
      providers = parseProviders(subscriptionsText, options.subscriptions);
    }

    const output = renderTemplate(templateText, providers);
    tmpPath = writeAtomically(outputPath, output);
    if (options.check) runCheck(tmpPath);
    replaceFile(tmpPath, outputPath);
    tmpPath = undefined;

    console.log(
      `${colors.green("✓")} Generated ${colors.bold(outputPath)} ${colors.dim(`with ${providers.length} provider(s)`)}`,
    );
  } catch (error) {
    if (tmpPath) fs.rmSync(tmpPath, { force: true });
    reportError(error.message);
    process.exit(1);
  }
}
