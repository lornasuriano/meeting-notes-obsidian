/**
 * User configuration.
 *
 * Everything that is specific to one person (where their vault lives, how
 * they appear in transcripts, their timezone, which sources they use) lives
 * in `config.json` at the repo root. `config.example.json` is the template.
 *
 * The file is read once, merged over the defaults below, and exported as
 * `config`. Loading never throws: tests and `--help` must work without a
 * config. Code that actually touches the vault calls `requireConfig()`, which
 * fails with a message that says what to fix.
 *
 * `MEETING_NOTES_CONFIG` points to a different file (useful for tests).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = process.env.MEETING_NOTES_CONFIG
  ? path.resolve(process.env.MEETING_NOTES_CONFIG)
  : path.join(ROOT, "config.json");

const DEFAULTS = {
  // Absolute path to the Obsidian vault.
  vaultPath: "",

  // How the vault owner is called in prose ("these notes are for <ownerName>").
  ownerName: "",
  // Every way the owner shows up as a speaker in transcripts, in any source.
  // Without this the owner gets linked as a participant of every meeting.
  aliases: [],

  // Decides which day a meeting belongs to. Defaults to the machine's zone.
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",

  // Language the notes are written in. Section headings stay in English
  // (the code reads them); the prose follows this.
  language: "English",

  // Model used by `claude -p` for summaries.
  model: "claude-opus-5-5",
  // Path to the Claude Code CLI. Empty = look it up in PATH and the usual
  // install locations.
  claudePath: "",

  // Vault layout, relative to vaultPath.
  folders: {
    meetings: "Meetings",
    people: "People",
    // Old versions of a rewritten note are moved here, never deleted.
    archive: "System/Archive",
    // Dictionary of proper names and their known misspellings.
    properNames: "System/Proper names.md",
    // Optional: subfolder names here are treated as project names.
    projects: "Projects",
  },

  // Which follow-up questions a new person note gets. Each one is asked only
  // while its field or section is still empty. See lib/person-questions.mjs
  // for the wording and where each answer goes. Turning a section's question
  // off also leaves that section out of new person notes.
  personQuestions: {
    role: true,
    company: true,
    location: true,
    aliases: true,
    met_through: true,
    relationship: true,
    channel: true,
    projects: true,
    pending: true,
    next_step: true,
    corrections: true,
    money: false,
    brings: false,
    before_you_talk: false,
    sensitive: false,
    contact: false,
  },

  sources: {
    fathom: {
      enabled: true,
      mcpUrl: "https://api.fathom.ai/mcp",
      // Pinned on purpose: a new mcp-remote release must not change behavior
      // overnight without anyone deciding it.
      mcpPackage: "mcp-remote@0.14.3",
      // Extra names the owner appears as in this source only (Fathom uses the
      // account / workspace name, for example).
      aliases: [],
    },
    wispr: {
      enabled: true,
      mcpUrl: "https://api.wisprflow.ai/connect/mcp",
      mcpPackage: "mcp-remote@0.14.3",
      aliases: [],
    },
  },
  // When the same meeting shows up in both sources, the first one wins.
  sourcePriority: ["fathom", "wispr"],
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Deep merge; arrays and scalars from `over` replace those in `base`. */
function merge(base, over) {
  if (!isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(base?.[k]) && isPlainObject(v) ? merge(base[k], v) : v;
  }
  return out;
}

function readFile() {
  if (!fs.existsSync(CONFIG_FILE)) return { data: {}, error: null, found: false };
  try {
    return { data: JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")), error: null, found: true };
  } catch (err) {
    return { data: {}, error: `${path.basename(CONFIG_FILE)} is not valid JSON: ${err.message}`, found: true };
  }
}

const expandHome = (p) => (typeof p === "string" && p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/** The Claude Code CLI: the configured path, or the first one found. */
export function findClaude(configured) {
  if (configured) return expandHome(configured);
  const candidates = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].map((dir) => path.join(dir, "claude"));
  return candidates.find((file) => fs.existsSync(file)) ?? "claude";
}

function load() {
  const { data, error, found } = readFile();
  const cfg = merge(DEFAULTS, data);
  cfg.vaultPath = cfg.vaultPath ? path.resolve(expandHome(cfg.vaultPath)) : "";
  cfg.claudePath = findClaude(cfg.claudePath);
  cfg.aliases = (cfg.aliases ?? []).map(String).filter(Boolean);
  return { cfg, error, found };
}

const loaded = load();
export const config = loaded.cfg;

/** Absolute path of a vault folder or file from `config.folders`. */
export function vaultPath(key) {
  return path.join(config.vaultPath, config.folders[key]);
}

/**
 * What's wrong with the configuration, as a list of human-readable problems.
 * Empty list = ready to run.
 */
export function configProblems() {
  const problems = [];
  if (loaded.error) return [loaded.error];
  if (!loaded.found) {
    return [`No config file at ${CONFIG_FILE}. Copy config.example.json to config.json and fill it in.`];
  }
  if (!config.vaultPath) problems.push(`"vaultPath" is empty in ${path.basename(CONFIG_FILE)}.`);
  else if (!fs.existsSync(config.vaultPath)) problems.push(`The vault folder does not exist: ${config.vaultPath}`);
  if (!config.ownerName) problems.push(`"ownerName" is empty in ${path.basename(CONFIG_FILE)}.`);
  if (!config.aliases.length) {
    problems.push(`"aliases" is empty: list how you appear in transcripts, or you will be linked to every meeting.`);
  }
  return problems;
}

/** Throws with every problem at once if the config is not usable. */
export function requireConfig() {
  const problems = configProblems();
  if (problems.length) {
    throw new Error(`Configuration problem:\n  - ${problems.join("\n  - ")}`);
  }
  return config;
}
