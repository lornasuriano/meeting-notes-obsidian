#!/usr/bin/env node
/**
 * Guided setup: asks a few questions and does the install steps of the README
 * for you. Safe to run again: it starts from your current config.json, never
 * overwrites a file in your vault, and skips what's already done.
 *
 *   1. Checks macOS, Node and Claude Code.
 *   2. Asks for the vault, your name and how you appear in transcripts, your
 *      timezone, the notes' language and which sources you use, and writes
 *      config.json.
 *   3. Copies the starter files into the vault.
 *   4. Connects Fathom and Wispr Flow (opens the browser to authorize).
 *   5. Optionally saves the question webhook in .env.
 *   6. Optionally does a dry run and installs the agent that runs every 15
 *      minutes.
 *
 * Usage: ./bin/setup.mjs   (or npm run setup)
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { CONFIG_FILE, ROOT, config as loadedConfig } from "../lib/config.mjs";
import { hasCachedAuth } from "../lib/mcp-client.mjs";
import {
  EXAMPLE_CONFIG, buildConfig, copyVaultTemplate, defaultAliases, expandHome, listObsidianVaults,
  macFullName, readEnvWebhook, readJson, splitList, writeConfig, writeEnvWebhook,
} from "../lib/setup.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("Usage: setup.mjs\n\nAsks a few questions and sets everything up. Safe to run again.");
  process.exit(0);
}

// --------------------------------------------------------------------------
// Terminal input
//
// Lines are queued as they arrive, so answers piped in (or typed ahead) are
// never lost. The interface is closed while a child process (the browser
// authorization, the dry run) has the terminal, and reopened afterwards.
// --------------------------------------------------------------------------

let rl = null;
let pending = null;
const queue = [];

function openInput() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("line", (line) => {
    if (pending) {
      const resolve = pending;
      pending = null;
      resolve(line);
    } else queue.push(line);
  });
  rl.on("close", () => {
    if (!rl?.handingOver) {
      console.log("\nSetup stopped. Run it again any time: npm run setup");
      process.exit(1);
    }
  });
}

function ask(question, fallback = "") {
  const hint = fallback ? ` [${fallback}]` : "";
  rl.setPrompt(`${question}${hint} `);
  rl.prompt();
  const answer = queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => { pending = resolve; });
  return answer.then((line) => {
    if (!process.stdin.isTTY) process.stdout.write(`${line}\n`);
    return line.trim() || fallback;
  });
}

async function yesNo(question, fallback) {
  for (;;) {
    const a = (await ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"}`)).toLowerCase();
    if (!a) return fallback;
    if (["y", "yes"].includes(a)) return true;
    if (["n", "no"].includes(a)) return false;
  }
}

/** Runs one of this repo's scripts with the terminal handed over to it. */
function runScript(script, args = []) {
  rl.handingOver = true;
  rl.close();
  const res = spawnSync(process.execPath, [path.join(ROOT, "bin", script), ...args], { stdio: "inherit", cwd: ROOT });
  openInput();
  return res.status === 0;
}

const step = (n, title) => console.log(`\n── ${n}. ${title} ${"─".repeat(Math.max(0, 60 - title.length))}\n`);
const ok = (msg) => console.log(`  ✓ ${msg}`);
const warn = (msg) => console.log(`  ! ${msg}`);

// --------------------------------------------------------------------------

const SOURCES = [
  {
    id: "fathom",
    label: "Fathom",
    aliasHint: "Other names you appear as in Fathom (it often uses your workspace or company name), comma separated, or Enter for none:",
  },
  {
    id: "wispr",
    label: "Wispr Flow",
    note: "Wispr Flow needs Cloud Sync turned on, and you must sign in to Wispr with Google, Apple or Microsoft (email and password don't work with the connector).",
  },
];

function checkRequirements() {
  step(1, "Requirements");
  if (process.platform !== "darwin") {
    console.error("  This only runs on macOS.");
    process.exit(1);
  }
  ok("macOS");

  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) {
    console.error(`  Node.js 22 or newer is needed; this is ${process.versions.node}. Update it and run setup again.`);
    process.exit(1);
  }
  ok(`Node.js ${process.versions.node}`);

  const claude = loadedConfig.claudePath;
  if (fs.existsSync(claude)) ok(`Claude Code (${claude})`);
  else warn("Claude Code not found. Install it and log in (run `claude` once in a terminal) before the first real run, or set \"claudePath\" in config.json.");
}

async function chooseVault(current) {
  const vaults = listObsidianVaults();
  const options = [...new Set([current, ...vaults].filter(Boolean))];
  if (options.length) {
    console.log("Your Obsidian vaults:");
    options.forEach((v, i) => console.log(`  ${i + 1}. ${v}`));
    console.log();
  }

  for (;;) {
    const answer = options.length
      ? await ask("Which vault should the notes go in? Type its number or a folder path:", "1")
      : await ask("Path of the Obsidian vault the notes should go in:");
    if (!answer) continue;

    const n = Number(answer);
    const chosen = Number.isInteger(n) && n >= 1 && n <= options.length
      ? options[n - 1]
      : path.resolve(expandHome(answer));

    if (!fs.existsSync(chosen) || !fs.statSync(chosen).isDirectory()) {
      warn(`There's no folder at ${chosen}.`);
      continue;
    }
    if (!fs.existsSync(path.join(chosen, ".obsidian")) && !(await yesNo("That folder has never been opened in Obsidian. Use it anyway?", false))) {
      continue;
    }
    return chosen;
  }
}

async function chooseTimezone(current) {
  for (;;) {
    const tz = await ask("Your timezone (it decides which day a meeting belongs to):", current);
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return tz;
    } catch {
      warn(`"${tz}" isn't a timezone. Use a name like America/New_York or Europe/Madrid.`);
    }
  }
}

async function chooseSources(existing) {
  for (;;) {
    const sources = {};
    for (const s of SOURCES) {
      const was = existing?.[s.id];
      const enabled = await yesNo(`Do you use ${s.label}?`, was?.enabled ?? true);
      sources[s.id] = { enabled };
      if (enabled && s.aliasHint) {
        sources[s.id].aliases = splitList(await ask(s.aliasHint, (was?.aliases ?? []).join(", ")));
      }
    }
    if (Object.values(sources).some((s) => s.enabled)) return sources;
    warn("You need at least one of the two: that's where the meetings come from.");
  }
}

async function configure() {
  step(2, "Your configuration");
  const existing = readJson(CONFIG_FILE);
  const shown = path.dirname(CONFIG_FILE) === ROOT ? path.basename(CONFIG_FILE) : CONFIG_FILE;
  if (existing) console.log(`Updating ${shown}. Press Enter to keep the value in [brackets].\n`);

  const vaultPath = await chooseVault(existing?.vaultPath ? path.resolve(expandHome(existing.vaultPath)) : "");

  console.log();
  const ownerName = await ask("Your name, as it should appear in the notes:", existing?.ownerName || macFullName());

  console.log(`
Transcripts name you however your account or the speech recognition does.
Any spelling not listed here looks like a stranger: you'd get linked to your
own meetings, or a note about yourself.`);
  const aliases = splitList(await ask(
    "Every way you show up as a speaker, comma separated:",
    (existing?.aliases?.length ? existing.aliases : defaultAliases(ownerName)).join(", "),
  ));

  console.log();
  const timezone = await chooseTimezone(existing?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const language = await ask("Language the notes are written in:", existing?.language || "English");

  console.log();
  const sources = await chooseSources(existing?.sources);

  const cfg = buildConfig(existing ?? readJson(EXAMPLE_CONFIG), { vaultPath, ownerName, aliases, timezone, language, sources });
  writeConfig(CONFIG_FILE, cfg);
  console.log();
  ok(`Saved ${CONFIG_FILE}`);
  console.log("    Everything else (which questions person notes get, folder names, the model) can be changed there; see the README.");
  return cfg;
}

async function setUpVault(cfg) {
  step(3, "Starter files in the vault");
  const plan = copyVaultTemplate(cfg.vaultPath, { folders: cfg.folders, dryRun: true });
  if (!plan.added.length) {
    ok("Already there.");
    return;
  }
  console.log("These files would be added (existing files are never overwritten):");
  plan.added.forEach((f) => console.log(`  + ${f}`));
  plan.skipped.forEach((f) => console.log(`  = ${f} (you already have it; left as is)`));
  console.log();
  if (await yesNo("Add them?", true)) {
    copyVaultTemplate(cfg.vaultPath, { folders: cfg.folders });
    ok(`Added ${plan.added.length} file(s).`);
  } else {
    warn("Skipped. You can copy them later from vault-template/.");
  }
}

async function connectSources(cfg) {
  step(4, "Connect your recording apps");
  for (const s of SOURCES) {
    if (!cfg.sources?.[s.id]?.enabled) continue;
    const url = cfg.sources[s.id].mcpUrl ?? loadedConfig.sources[s.id].mcpUrl;
    if (hasCachedAuth(url)) {
      ok(`${s.label}: already connected.`);
      continue;
    }
    if (s.note) console.log(`${s.note}\n`);
    if (!(await yesNo(`Connect ${s.label} now? A browser window opens to authorize it.`, true))) {
      warn(`${s.label} not connected. Later: ./bin/probe-mcp.mjs --url ${url}`);
      continue;
    }
    console.log(`\nAuthorize in the browser, then come back here. When it's connected, a list of ${s.label}'s tools is printed.\n`);
    runScript("probe-mcp.mjs", ["--url", url]);
    console.log();
    if (hasCachedAuth(url)) ok(`${s.label} connected.`);
    else warn(`${s.label} didn't connect. Try again later: ./bin/probe-mcp.mjs --url ${url}`);
  }
}

async function setUpWebhook() {
  step(5, "Question webhook (optional)");
  const current = readEnvWebhook();
  if (current.url && current.auth) {
    ok("Already set in .env; left as is.");
    return;
  }
  console.log(`If you have Grokbot or another agent that asks you the open questions and
writes your answers into the notes, the pipeline can notify it by webhook.
Without one, you answer the questions in the notes yourself.\n`);
  if (!(await yesNo("Do you have a webhook to notify?", false))) return;

  const url = await ask("Webhook URL:");
  const auth = await ask("Value of the Authorization header (e.g. Bearer xxx):");
  if (!url || !auth) {
    warn("Both are needed; skipped. You can fill them in .env later.");
    return;
  }
  writeEnvWebhook({ url, auth });
  ok("Saved in .env (only readable by you).");
}

async function finish() {
  step(6, "Try it and start it");
  if (await yesNo("Do a dry run now? It checks everything and lists what it would process, without writing anything.", true)) {
    console.log();
    runScript("process-meetings.mjs", ["--dry-run"]);
    console.log();
  }

  let installed = false;
  if (await yesNo("Start running it every 15 minutes from now on?", true)) {
    console.log();
    installed = runScript("install-agent.mjs");
  }

  console.log(`
Done.

  - The first run picks up meetings from now on. To bring in past ones:
      ./bin/process-meetings.mjs --since 2026-01-01T00:00:00Z --limit 2
  - Open questions show up at the end of a note: answer on the line that
    starts with ">", and the next run rewrites the note with your answers.
  - Logs are in logs/. ${installed ? "Stop the schedule with: npm run uninstall-agent" : "Start the schedule with: npm run install-agent"}
  - Change your answers any time by running: npm run setup`);
}

openInput();
console.log("Setting up meeting-notes-obsidian. Ctrl+C stops at any point; run it again to continue.");
checkRequirements();
const cfg = await configure();
await setUpVault(cfg);
await connectSources(cfg);
await setUpWebhook();
await finish();
rl.handingOver = true;
rl.close();
