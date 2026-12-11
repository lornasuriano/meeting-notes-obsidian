/**
 * The proper-names dictionary: `System/Proper names.md` in the vault
 * (`folders.properNames` in config.json).
 *
 * It is the note where the owner records how each company, product and person
 * that speech recognition mangles is actually spelled. It has three-column
 * tables, one per section:
 *
 *   | Spelling | Not | What it is |
 *   |---|---|---|
 *   | **Zentrix** | Centrics, Sentrix | Analytics vendor |
 *
 * It is used in three places:
 *
 * 1. Before the summary: it goes whole into the prompt, wrong spellings
 *    included, so the model recognizes them.
 * 2. After the summary: a check in code replaces any spelling from the "Not"
 *    column that slipped into the note anyway.
 * 3. When a note is redone with answers: every spelling correction the owner
 *    made ("it was Jay, not Jane") is added to the table, so the next meeting
 *    comes out right without asking again.
 */

import fs from "node:fs";
import path from "node:path";

import { vaultPath } from "./config.mjs";
import { normalizeName, setFrontmatterKey, splitNote } from "./vault.mjs";

export const DICTIONARY_FILE = vaultPath("properNames");

const SECTION_PEOPLE = "People";
const SECTION_COMPANIES = "Companies & products";
const HEADER = "| Spelling | Not | What it is |";

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const cells = (line) =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

const unbold = (s) => s.replace(/\*\*/g, "").replace(/^["']|["']$/g, "").trim();

const splitVariants = (s) =>
  unbold(s).split(",").map((v) => v.trim().replace(/^["']|["']$/g, "")).filter(Boolean);

/**
 * The rows of every table in the note. Each one knows its section and line
 * number, which is what `addToDictionary` uses to edit it.
 */
export function parseDictionary(text) {
  const entries = [];
  let section = null;
  const lines = text.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { section = h[1]; continue; }
    if (!line.trim().startsWith("|")) continue;

    const c = cells(line);
    // The header and the separator are not entries.
    if (c.length < 2 || /^:?-{3,}:?$/.test(c[0]) || /^spelling$/i.test(c[0])) continue;

    const correct = unbold(c[0]);
    if (!correct) continue;
    entries.push({
      section,
      correct,
      variants: splitVariants(c[1] ?? "").filter((v) => v !== correct),
      what: (c[2] ?? "").trim(),
      line: i,
    });
  }
  return entries;
}

export function loadDictionary({ file = DICTIONARY_FILE } = {}) {
  try {
    return parseDictionary(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/** The dictionary as the model reads it. */
export function renderDictionary(entries) {
  return entries
    .map((e) => {
      const not = e.variants.length ? ` — not: ${e.variants.map((v) => `"${v}"`).join(", ")}` : "";
      // Wikilinks in the "What it is" column are for Obsidian; the model only
      // needs the name.
      const what = e.what ? ` — ${e.what.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b ?? a)}` : "";
      return `- **${e.correct}**${not}${what}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Checking a note
// ---------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces every spelling from the "Not" column in `text` with the correct one.
 *
 * Case-sensitive on purpose: "ZENTRIX" can be right while "Zentrics" is not,
 * and the table can list both. Only whole words match, so "Sam" does not
 * touch "Samantha".
 *
 * If the correct spelling has more words than the wrong one ("North Wind" →
 * Northwind Labs), a tail that is already written is absorbed: "North Wind
 * Labs" becomes "Northwind Labs", not "Northwind Labs Labs".
 */
export function fixNames(text, entries) {
  const changes = new Map();
  let out = String(text);

  // Longer variants first: "Many Chat" before a lone "Many".
  const pairs = entries
    .flatMap((e) => e.variants.map((v) => ({ variant: v, correct: e.correct })))
    .filter((p) => p.variant && p.variant !== p.correct)
    .sort((a, b) => b.variant.length - a.variant.length);

  for (const { variant, correct } of pairs) {
    const words = correct.split(/\s+/);
    const tails = words.slice(1).map((_, i) => " " + words.slice(i + 1).join(" "));
    const tail = tails.length ? `(?:${tails.map((t) => escapeRe(t).replace(/ /g, "\\s+")).join("|")})?` : "";
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(variant)}${tail}(?![\\p{L}\\p{N}_])`, "gu");

    out = out.replace(re, (m) => {
      if (m === correct) return m;
      const key = `${variant} → ${correct}`;
      changes.set(key, (changes.get(key) ?? 0) + 1);
      return correct;
    });
  }

  return { text: out, changes: [...changes].map(([change, times]) => ({ change, times })) };
}

// ---------------------------------------------------------------------------
// Learning: what the owner corrected
// ---------------------------------------------------------------------------

/**
 * The lines of the `---CORRECTIONS---` block the model returns:
 * `- Correct | wrong1, wrong2 | person|company | what it is`.
 */
export function parseCorrections(block) {
  return String(block ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
    .filter((l) => l.includes("|"))
    .map((l) => {
      const [correct = "", variants = "", kind = "", what = ""] = l.split("|").map((c) => c.trim());
      return {
        correct: unbold(correct),
        variants: splitVariants(variants),
        kind: /person/i.test(kind) ? "person" : "company",
        what,
      };
    })
    .filter((c) => c.correct && c.variants.length);
}

/**
 * Keeps only the corrections that really come from the owner.
 *
 * The model proposes; the code checks. A false dictionary entry would be
 * applied to every future note, so the correct spelling must appear in the
 * owner's answers and the wrong one must appear in the source text (the
 * transcript, or the notes being corrected). Everything else is dropped with
 * its reason.
 */
export function validateCorrections(corrections, { answers, source }) {
  const inAnswers = ` ${normalizeName(answers ?? "")} `;
  const inSource = ` ${normalizeName(source ?? "")} `;
  const accepted = [];
  const rejected = [];

  for (const c of corrections) {
    if (!inAnswers.includes(` ${normalizeName(c.correct)} `)) {
      rejected.push({ ...c, reason: `"${c.correct}" does not appear in the answers` });
      continue;
    }
    const variants = c.variants.filter(
      (v) => normalizeName(v) && inSource.includes(` ${normalizeName(v)} `) && v !== c.correct,
    );
    if (!variants.length) {
      rejected.push({ ...c, reason: `none of "${c.variants.join(", ")}" appears in the source text` });
      continue;
    }
    accepted.push({ ...c, variants });
  }
  return { accepted, rejected };
}

/**
 * Adds corrections to the dictionary note.
 *
 * If the correct name already has a row, the new spellings are added to its
 * "Not" column. If not, a row is added at the end of its section's table. A
 * spelling that is already the wrong spelling of ANOTHER name is left alone:
 * that is a conflict for the owner to resolve, and it is returned so it can
 * be reported.
 *
 * If the note does not exist yet it is created with both sections.
 */
export function addToDictionary(corrections, { file = DICTIONARY_FILE, today } = {}) {
  const result = { added: [], extended: [], conflicts: [] };
  if (!corrections.length) return result;

  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = emptyDictionary(today);
  }
  const original = fs.existsSync(file) ? text : null;
  const lines = text.split("\n");
  const entries = parseDictionary(text);
  const key = (s) => s.toLowerCase();

  const rowOf = new Map(entries.map((e) => [key(e.correct), e]));
  const ownerOf = new Map();
  for (const e of entries) for (const v of e.variants) ownerOf.set(v, e.correct);

  const newBySection = new Map();

  for (const c of corrections) {
    const free = [];
    for (const v of c.variants) {
      const owner = ownerOf.get(v);
      if (owner && key(owner) !== key(c.correct)) {
        result.conflicts.push(`"${v}" is already listed as a wrong spelling of ${owner}, not of ${c.correct}`);
      } else if (rowOf.has(key(v))) {
        result.conflicts.push(`"${v}" is a correct name in the dictionary; not marking it as a misspelling of ${c.correct}`);
      } else if (!owner) {
        free.push(v);
        ownerOf.set(v, c.correct);
      }
    }
    if (!free.length) continue;

    const existing = rowOf.get(key(c.correct));
    if (existing && existing.line >= 0) {
      const all = [...existing.variants, ...free];
      const cs = cells(lines[existing.line]);
      cs[1] = all.join(", ");
      while (cs.length < 3) cs.push("");
      lines[existing.line] = `| ${cs.join(" | ")} |`;
      existing.variants = all;
      result.extended.push({ correct: existing.correct, variants: free });
    } else if (existing) {
      // Added earlier in this same call: still pending insertion.
      existing.variants.push(...free);
      result.extended.push({ correct: existing.correct, variants: free });
    } else {
      const section = c.kind === "person" ? SECTION_PEOPLE : SECTION_COMPANIES;
      const row = { correct: c.correct, variants: free, what: c.what.replace(/\|/g, "/"), line: -1 };
      if (!newBySection.has(section)) newBySection.set(section, []);
      newBySection.get(section).push(row);
      rowOf.set(key(c.correct), row);
      result.added.push({ correct: c.correct, variants: free, section });
    }
  }

  // New rows go at the end of their section's table. They are inserted from
  // the bottom up so line numbers stay valid.
  const inserts = [];
  for (const [section, rows] of newBySection) {
    const render = rows.map((r) => `| **${r.correct}** | ${r.variants.join(", ")} | ${r.what} |`);
    const last = entries.filter((e) => e.section === section).at(-1);
    if (last) {
      inserts.push({ after: last.line, render });
      continue;
    }
    // The section exists but its table is empty: right after the separator.
    const heading = lines.findIndex((l) => l.trim() === `## ${section}`);
    if (heading >= 0) {
      const next = lines.findIndex((l, i) => i > heading && /^##\s/.test(l));
      const end = next < 0 ? lines.length : next;
      const sep = lines.findIndex((l, i) => i > heading && i < end && /^\|\s*:?-{3,}/.test(l.trim()));
      if (sep >= 0) {
        inserts.push({ after: sep, render });
        continue;
      }
      inserts.push({ after: heading, render: ["", HEADER, "|---|---|---|", ...render] });
      continue;
    }
    // No such section: create it before the first standalone `---` after the
    // frontmatter (which separates the tables from any closing notes), or at
    // the end.
    const fmEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
    let cut = lines.findIndex((l, i) => i > fmEnd && l.trim() === "---");
    if (cut < 0) cut = lines.length;
    inserts.push({ after: cut - 1, render: ["", `## ${section}`, "", HEADER, "|---|---|---|", ...render, ""] });
  }
  inserts.sort((a, b) => b.after - a.after);
  for (const { after, render } of inserts) lines.splice(after + 1, 0, ...render);

  let updated = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  if (today) {
    const { raw, body } = splitNote(updated);
    if (raw !== null) updated = `---\n${setFrontmatterKey(raw, "updated", today)}\n---\n${body}`;
  }
  if (updated !== original) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, updated);
    fs.renameSync(tmp, file);
  }
  return result;
}

/** A new, empty dictionary note. Same layout as the one in vault-template/. */
export function emptyDictionary(today = "") {
  return [
    "---",
    "type: system",
    `updated: ${today}`,
    "---",
    "",
    "# Proper names",
    "",
    "How names that speech recognition gets wrong are actually spelled. The",
    "meeting pipeline reads this before every summary, fixes any spelling from",
    "the **Not** column that slips into a note, and adds a row whenever you",
    "correct a name in an answer.",
    "",
    `## ${SECTION_PEOPLE}`,
    "",
    HEADER,
    "|---|---|---|",
    "",
    `## ${SECTION_COMPANIES}`,
    "",
    HEADER,
    "|---|---|---|",
    "",
  ].join("\n");
}
