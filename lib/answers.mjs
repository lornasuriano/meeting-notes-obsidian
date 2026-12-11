/**
 * Persistent log of every answer given about each note.
 *
 * When a note is redone with its answers, the model gets the whole log, not
 * just the latest round. Otherwise corrections from earlier rounds ("it's
 * Zentrix, not Centrics") get lost when the note is rewritten, and the model
 * asks the same thing again in other words.
 *
 * Before rewriting a note, the answered questions of its current version (and
 * of its archived versions) are harvested and accumulated here, per note. The
 * key is the meeting key (`fathom:123`) for meeting notes and `person:<name>`
 * for person notes.
 *
 * A round can also come from somewhere else: when an answer on a person note
 * contradicts a meeting note, the correction is appended to that meeting's
 * log as a round of kind `correction`. Those rounds are authoritative input
 * like any other, but they don't count against MAX_ROUNDS: the owner never
 * got asked anything about that meeting.
 *
 * Lives in `state/answers/`, which is gitignored: it is vault data.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { extractAnswers } from "./questions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const LOG_DIR = path.join(ROOT, "state", "answers");

/**
 * How many rounds of questions a note can have in its whole life: the first
 * version's and, at most, one more when it is redone. After that the note is
 * closed as complete with whatever is known.
 */
export const MAX_ROUNDS = 2;

export const ROUND_KIND = Object.freeze({ answers: "answers", correction: "correction" });

function fileFor(key, dir) {
  return path.join(dir, `${key.replace(/[^a-z0-9-]/gi, "_")}.json`);
}

export function loadLog(key, { dir = LOG_DIR } = {}) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(key, dir), "utf8"));
  } catch {
    return { key, rounds: [] };
  }
}

function saveLog(log, { dir = LOG_DIR } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = fileFor(log.key, dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(log, null, 2));
  fs.renameSync(tmp, file);
}

const roundId = (pairs) => crypto.createHash("sha256").update(JSON.stringify(pairs)).digest("hex").slice(0, 16);

function addRound(log, round) {
  if (log.rounds.some((r) => r.id === round.id)) return false;
  log.rounds.push(round);
  log.rounds.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  log.updated = new Date().toISOString();
  return true;
}

/**
 * Adds to the log the answers found in the given versions of the note.
 *
 * Each version with answers is one round. A round is identified by the
 * content of its pairs, so harvesting the same version twice (a run that
 * failed halfway, the same note read from the vault and from the archive)
 * does not count twice.
 *
 * `versions` is `[{ origin, date, body }]`; order doesn't matter, rounds are
 * sorted by date.
 */
export function harvest(key, versions, opts = {}) {
  const log = loadLog(key, opts);
  let added = 0;

  for (const v of versions) {
    const pairs = extractAnswers(v.body);
    if (!pairs.length) continue;
    if (addRound(log, { id: roundId(pairs), kind: ROUND_KIND.answers, origin: v.origin, date: v.date, pairs })) {
      added++;
    }
  }

  if (added) saveLog(log, opts);
  return { log, added };
}

/**
 * Appends a correction round that did not come from the note's own questions.
 * Returns false if the exact same correction was already logged.
 */
export function addCorrection(key, { origin, pairs, date = new Date().toISOString() }, opts = {}) {
  if (!pairs.length) return false;
  const log = loadLog(key, opts);
  const added = addRound(log, { id: roundId(pairs), kind: ROUND_KIND.correction, origin, date, pairs });
  if (added) saveLog(log, opts);
  return added;
}

/** Rounds in which the owner was actually asked something about this note. */
export function askedRounds(log) {
  return log.rounds.filter((r) => (r.kind ?? ROUND_KIND.answers) === ROUND_KIND.answers).length;
}

/**
 * The log's pairs without repeats: if the same question was answered in two
 * rounds, the newest answer wins, because it is the one that corrects.
 */
export function uniquePairs(log) {
  const byQuestion = new Map();
  for (const round of log.rounds) {
    for (const p of round.pairs) byQuestion.set(normalizeText(p.question), p);
  }
  return [...byQuestion.values()];
}

/** The log as the model reads it, or null if there is nothing in it. */
export function renderLog(log) {
  const pairs = uniquePairs(log);
  if (!pairs.length) return null;
  return pairs.map((p) => `- **${p.question}**\n  ${p.answer}`).join("\n");
}

// Words that don't tell one question from another, in Spanish and English
// (meetings and answers can be in either).
const STOPWORDS = new Set(
  ("quien quienes que cual cuales como cuando donde porque para por con sin una uno unos unas los las del " +
   "este esta esto estos estas ese esa eso esos esas aqui aca alla tiene tienen hay fue era son estan " +
   "persona alguien algo nota ficha reunion conversacion dijo dice dicen mencionan menciono nombra " +
   "nombran refieren refiere otro otra otros otras " +
   "who whom whose what which when where why how that this these those there their they them with " +
   "without from about into does did have has had were was been being is are the and for " +
   "person someone something note meeting conversation speaker said says mentioned mentions " +
   "mention named called refers referred other others another anything else").split(" "),
);

export function normalizeText(s) {
  return String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9.\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function keywords(s) {
  return new Set(
    normalizeText(s)
      .split(" ")
      .map((w) => w.replace(/^\.+|\.+$/g, ""))
      .filter((w) => w.length >= 4 && !STOPWORDS.has(w)),
  );
}

/**
 * The logged pair that already covers this question, or null.
 *
 * A safety net, not the main mechanism: the prompt already tells the model
 * what has been answered. It compares keywords against the stored question
 * and answer, because the same doubt comes back worded differently ("Who is
 * the person behind Centrics?" vs "Who runs Centrics?") and sometimes what
 * gives it away is a name that appears only in the answer.
 */
export function alreadyAnswered(question, log) {
  const q = keywords(question);
  if (q.size < 2) return null;
  for (const p of uniquePairs(log)) {
    const previous = keywords(`${p.question} ${p.answer}`);
    let shared = 0;
    for (const w of q) if (previous.has(w)) shared++;
    // More than half of what makes the new question distinct is already in an
    // answered one, and at least two words: with one, anything matches.
    if (shared >= 2 && shared / q.size >= 0.5) return p;
  }
  return null;
}

/** Moves a log to a new key (a person note that was renamed). */
export function moveLog(oldKey, newKey, { dir = LOG_DIR } = {}) {
  const from = fileFor(oldKey, dir);
  if (!fs.existsSync(from)) return false;
  const log = loadLog(oldKey, { dir });
  saveLog({ ...log, key: newKey }, { dir });
  fs.unlinkSync(from);
  return true;
}
