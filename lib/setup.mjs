/**
 * The parts of `bin/setup.mjs` that don't talk to the user: finding vaults,
 * building config.json, copying the starter vault and writing .env. Kept here
 * so they can be tested without a terminal.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ROOT } from "./config.mjs";

export const EXAMPLE_CONFIG = path.join(ROOT, "config.example.json");
export const TEMPLATE_DIR = path.join(ROOT, "vault-template");
export const ENV_FILE = path.join(ROOT, ".env");
export const OBSIDIAN_REGISTRY = path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");

const DEFAULT_FOLDERS = { meetings: "Meetings", people: "People", properNames: "System/Proper names.md" };

/**
 * The vaults Obsidian knows about, most recently opened first. Only folders
 * that still exist. Empty if Obsidian isn't installed or never opened one.
 */
export function listObsidianVaults(registry = OBSIDIAN_REGISTRY) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(registry, "utf8"));
  } catch {
    return [];
  }
  return Object.values(data?.vaults ?? {})
    .filter((v) => typeof v?.path === "string" && fs.existsSync(v.path))
    .sort((a, b) => (b.open === true) - (a.open === true) || (b.ts ?? 0) - (a.ts ?? 0))
    .map((v) => v.path);
}

/** The Mac account's full name ("Alex Smith"), or "" if it can't be read. */
export function macFullName() {
  try {
    return execFileSync("id", ["-F"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** "Alex Smith" → ["Alex Smith", "Alex"]: the usual ways a person is transcribed. */
export function defaultAliases(fullName) {
  const name = String(fullName ?? "").trim();
  if (!name) return [];
  const first = name.split(/\s+/)[0];
  return [...new Set([name, first])];
}

/** "a, b ,, c" → ["a", "b", "c"], without duplicates. */
export function splitList(text) {
  return [...new Set(String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
}

export const expandHome = (p) => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/**
 * Reads a JSON file as written (not merged with defaults), or null if it's
 * missing or unreadable.
 */
export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The config to write: `base` (the existing config.json, or the example) with
 * the setup answers on top. Every other key in `base` is kept as is.
 */
export function buildConfig(base, answers) {
  const cfg = structuredClone(base ?? {});
  cfg.vaultPath = answers.vaultPath;
  cfg.ownerName = answers.ownerName;
  cfg.aliases = answers.aliases;
  cfg.timezone = answers.timezone;
  cfg.language = answers.language;
  cfg.sources ??= {};
  for (const [id, source] of Object.entries(answers.sources)) {
    cfg.sources[id] = { ...(cfg.sources[id] ?? {}), enabled: source.enabled };
    if (source.aliases) cfg.sources[id].aliases = source.aliases;
  }
  return cfg;
}

export function writeConfig(file, cfg) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

/**
 * Where each template file goes in the vault, following `folders` from the
 * config: the proper-names file moves with `folders.properNames`, and the
 * `.base` tables filter on the configured folders.
 */
function templatePlan(folders, templateDir) {
  const f = { ...DEFAULT_FOLDERS, ...(folders ?? {}) };
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== ".DS_Store") files.push(path.relative(templateDir, full).split(path.sep).join("/"));
    }
  };
  walk(templateDir);

  return files.sort().map((rel) => {
    let content = fs.readFileSync(path.join(templateDir, rel), "utf8");
    let dest = rel;
    if (rel === DEFAULT_FOLDERS.properNames) dest = f.properNames;
    if (rel === "People.base") content = content.replace(`file.inFolder("${DEFAULT_FOLDERS.people}")`, `file.inFolder(${JSON.stringify(f.people)})`);
    if (rel === "Meetings.base") content = content.replace(`file.inFolder("${DEFAULT_FOLDERS.meetings}")`, `file.inFolder(${JSON.stringify(f.meetings)})`);
    return { dest, content };
  });
}

/**
 * Copies the starter vault into `vaultPath`. Never overwrites: a file that
 * already exists is left alone and reported as skipped. `dryRun` only says
 * what would happen.
 */
export function copyVaultTemplate(vaultPath, { folders, templateDir = TEMPLATE_DIR, dryRun = false } = {}) {
  const added = [];
  const skipped = [];
  for (const { dest, content } of templatePlan(folders, templateDir)) {
    const target = path.join(vaultPath, dest);
    if (fs.existsSync(target)) {
      skipped.push(dest);
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { flag: "wx" });
    }
    added.push(dest);
  }
  return { added, skipped };
}

/** The webhook values already in .env, if any. */
export function readEnvWebhook(file = ENV_FILE) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { url: "", auth: "" };
  }
  const get = (key) => text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1].trim() ?? "";
  return { url: get("GROKBOT_WEBHOOK_URL"), auth: get("GROKBOT_WEBHOOK_AUTH") };
}

/**
 * Writes the webhook to .env, readable only by you (it holds a secret). Any
 * other lines already in .env are kept.
 */
export function writeEnvWebhook({ url, auth }, file = ENV_FILE) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  }
  for (const [key, value] of [["GROKBOT_WEBHOOK_URL", url], ["GROKBOT_WEBHOOK_AUTH", auth]]) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    text = re.test(text) ? text.replace(re, () => line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
  }
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
