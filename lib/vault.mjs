/**
 * Shared helpers to read and write notes in the Obsidian vault.
 *
 * The YAML parser is deliberately minimal: it understands only the subset the
 * notes in this vault use (scalars, inline lists `[a, b]` and block lists with
 * dashes). A full YAML dependency would be more surface than needed, and the
 * frontmatter here is always written by this same code.
 */

import fs from "node:fs";
import path from "node:path";

import { config, vaultPath } from "./config.mjs";

export const VAULT = config.vaultPath;

export const DIRS = {
  people: vaultPath("people"),
  meetings: vaultPath("meetings"),
  archive: vaultPath("archive"),
};

/**
 * The blocks of a person note that `sync-crm` owns. Everything between a pair
 * of markers is regenerated on every run; everything outside is the owner's.
 */
export const MARKERS = {
  meetings: {
    start: "<!-- crm:meetings:start -->",
    end: "<!-- crm:meetings:end -->",
  },
  mentions: {
    start: "<!-- crm:mentions:start -->",
    end: "<!-- crm:mentions:end -->",
  },
};

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/** Splits a note into its raw frontmatter and its body. */
export function splitNote(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { raw: null, body: text };
  return { raw: m[1], body: text.slice(m[0].length) };
}

function parseScalar(s) {
  const t = s.trim();
  if (t === "") return "";
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length > 1) ||
    (t.startsWith("'") && t.endsWith("'") && t.length > 1)
  ) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return t;
}

/** Splits an inline list respecting quotes: `["a, b", c]` → 2 items. */
function splitInline(s) {
  const out = [];
  let cur = "";
  let quote = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") out.push(cur);
  return out.map(parseScalar).filter((v) => v !== "");
}

export function parseFrontmatter(raw) {
  const fm = {};
  if (!raw) return fm;

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const [, key, rest] = m;

    if (rest.trim() === "") {
      // Either a block list or an empty value.
      const items = [];
      let j = i + 1;
      while (j < lines.length && /^\s*-\s+/.test(lines[j])) {
        items.push(parseScalar(lines[j].replace(/^\s*-\s+/, "")));
        j++;
      }
      if (items.length) {
        fm[key] = items;
        i = j - 1;
      } else {
        fm[key] = "";
      }
      continue;
    }

    const t = rest.trim();
    if (t.startsWith("[") && t.endsWith("]")) {
      fm[key] = splitInline(t.slice(1, -1));
    } else {
      fm[key] = parseScalar(t);
    }
  }
  return fm;
}

export function readNote(file) {
  const text = fs.readFileSync(file, "utf8");
  const { raw, body } = splitNote(text);
  return { text, raw, body, fm: parseFrontmatter(raw) };
}

/** A frontmatter value as a list, whatever shape it was written in. */
export function asList(v) {
  return Array.isArray(v) ? v : v ? [v] : [];
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function yamlScalar(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  if (/^[\[\]{}&*!|>%@`"']/.test(s) || /[:#]/.test(s) || /^\s|\s$/.test(s)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return s;
}

export function yamlList(items) {
  if (!items || items.length === 0) return "[]";
  return `[${items.map((i) => yamlScalar(i) || '""').join(", ")}]`;
}

/** Always-quoted YAML string, for values that must never be parsed as anything else. */
export function yamlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Rewrites one frontmatter key keeping the order and format of the rest. If
 * the key does not exist it is appended. This is what lets the code touch
 * `last_contact` without reordering or reformatting what the owner wrote.
 */
export function setFrontmatterKey(raw, key, valueLine) {
  const line = `${key}: ${valueLine}`.trimEnd();
  const re = new RegExp(`^${key}:.*$`, "m");
  if (re.test(raw)) return raw.replace(re, line);
  return `${raw}\n${line}`;
}

/** Writes the file only if the content changed. Returns true if it wrote. */
export function writeIfChanged(file, content) {
  try {
    if (fs.readFileSync(file, "utf8") === content) return false;
  } catch {
    /* does not exist: write it */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return true;
}

// ---------------------------------------------------------------------------
// Names and links
// ---------------------------------------------------------------------------

/** Normalizes names for comparison: no accents, no punctuation, lowercase. */
export function normalizeName(s) {
  return String(s)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The target of a wikilink: `[[A/B|C]]` → `B`. */
export function linkTarget(link) {
  const m = String(link).match(/\[\[([^\]]+)\]\]/);
  const inner = m ? m[1] : String(link);
  const noAlias = inner.split("|")[0];
  const parts = noAlias.split("/");
  return parts[parts.length - 1].trim();
}

/** Makes a title usable as a file name on macOS and in Obsidian. */
export function sanitizeTitle(title) {
  return String(title)
    .replace(/[\/\\:*?"<>|#^\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .replace(/[\s.]+$/, "");
}

// ---------------------------------------------------------------------------
// Context for the model
//
// The model runs with `--strict-mcp-config` and zero MCP servers: it cannot
// read the vault. Everything it knows about a person has to be injected by
// Node as text, and these functions are where it comes from.
// ---------------------------------------------------------------------------

/** From a person note's frontmatter, what helps to understand who is being talked about. */
const CONTEXT_KEYS = ["relationship", "role", "company", "location", "projects"];

/**
 * Removes what `sync-crm` and the question loop generate from a person note
 * body: tables of links to meetings and the questions block. They tell the
 * model nothing it can use and can be half the file.
 */
export function stripGenerated(body) {
  let out = body;
  for (const { start, end } of Object.values(MARKERS)) {
    const from = out.indexOf(start);
    const to = out.indexOf(end);
    if (from !== -1 && to > from) out = out.slice(0, from) + out.slice(to + end.length);
  }
  return out
    // Headings left hanging without their block.
    .replace(/^##\s+(Meetings|Mentioned in)\s*$/gm, "")
    .replace(/^##\s+Open questions\s*\n+<!-- questions -->[\s\S]*?<!-- \/questions -->/m, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * A person note, trimmed to send to the model.
 *
 * `## Sensitive` **is kept**: it helps to understand the dynamics of the
 * conversation. The prompt makes sure that, if it ends up in the note, it is
 * flagged (see the sensitive-information rule in `prompts/summarize.md`).
 */
export function personContext(name) {
  let note;
  try {
    note = readNote(path.join(DIRS.people, `${name}.md`));
  } catch {
    return null;
  }

  const body = stripGenerated(note.body)
    // The leading H1 repeats the name, which the context block already uses
    // as its heading. Only the top one: the rest is content.
    .replace(/^#\s+.+\n?/, "")
    // The "created automatically" callout is about the note, not the person.
    .replace(/^> \[!warning\][^\n]*\n(?:>.*\n?)*/m, "")
    .trim();

  const facts = CONTEXT_KEYS
    .map((k) => [k, note.fm[k]])
    .filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`);

  return { name, facts, body };
}

/**
 * The proper names the vault knows: companies, products and projects.
 *
 * Speech recognition mangles them ("Northwind" comes out "North Wind",
 * "Zentrix" comes out "Centrics") and the model, without the list, writes the
 * mangled spelling into the note. With the list in front of it, it recognizes
 * and fixes them.
 *
 * Comes from the `company:` of person notes and from the subfolders of the
 * projects folder (`folders.projects` in config.json), if there is one.
 */
export function vaultProperNames() {
  const out = new Set();

  for (const file of listNotes(DIRS.people)) {
    let fm;
    try { fm = readNote(file).fm; } catch { continue; }
    // `company:` often holds several, separated by · , / or "and".
    for (const part of String(fm.company ?? "").split(/[·,/]|\sand\s|\sy\s/)) {
      const clean = part.trim().replace(/^["']|["']$/g, "");
      if (clean.length > 2) out.add(clean);
    }
  }

  try {
    for (const e of fs.readdirSync(vaultPath("projects"), { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith(".") && e.name !== "Archive") {
        out.add(e.name);
      }
    }
  } catch { /* no projects folder: fine */ }

  // Case-insensitive dedup: `Acme.io` and `Acme.IO` are the same, and sending
  // both to the model only confuses it.
  const seen = new Map();
  for (const n of out) if (!seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * First names shared by two or more person notes.
 *
 * The prompt already says "when in doubt, ignore", but the model doesn't
 * notice there is doubt: it sees two full names that look nothing alike. When
 * the transcript says only "Maria", it picks one, and it can pick wrong. This
 * makes the ambiguity explicit.
 */
export function findAmbiguousNames() {
  const byFirst = new Map();

  for (const file of listNotes(DIRS.people)) {
    const name = path.basename(file, ".md");
    let fm;
    try { fm = readNote(file).fm; } catch { continue; }
    for (const key of [name, ...asList(fm.aliases)]) {
      const first = normalizeName(key).split(" ")[0];
      if (!first) continue;
      if (!byFirst.has(first)) byFirst.set(first, new Set());
      byFirst.get(first).add(name);
    }
  }

  const out = [];
  for (const [first, notes] of byFirst) {
    if (notes.size > 1) out.push({ first, notes: [...notes].sort() });
  }
  return out.sort((a, b) => a.first.localeCompare(b.first));
}

/**
 * Every `topics:` value already used in the vault, most frequent first.
 *
 * It goes to the model so it reuses instead of inventing: two names for the
 * same topic split it in two and `shared_topics` stops grouping well, which is
 * what it exists for.
 */
export function loadTopicsInUse() {
  const count = new Map();
  for (const file of listNotes(DIRS.meetings, { recursive: true })) {
    let fm;
    try { fm = readNote(file).fm; } catch { continue; }
    for (const t of asList(fm.topics)) {
      const clean = String(t).trim();
      if (clean) count.set(clean, (count.get(clean) ?? 0) + 1);
    }
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

/** Lists the .md files of a folder, skipping `_`-prefixed and hidden ones. */
export function listNotes(dir, { recursive = false } = {}) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (recursive) walk(full);
      } else if (e.name.endsWith(".md") && !e.name.startsWith("_") && !e.name.startsWith(".")) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}
