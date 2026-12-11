#!/usr/bin/env node
/**
 * Turns Fathom and Wispr Flow recordings into meeting notes in Obsidian.
 *
 * What one run does, in order:
 *
 *   P. PEOPLE   — person notes whose questions were answered get rewritten by
 *                 Claude with the answers. If an answer proves a meeting note
 *                 wrong, that meeting is queued to be redone.
 *   0. REDO     — meeting notes whose questions were answered, and meetings
 *                 queued by step P, are summarized again with every answer
 *                 and correction as authoritative input.
 *   1. COLLECT  — asks each source which meetings exist since its last check,
 *                 drops the ones already processed and downloads the
 *                 transcripts. Free: no model involved.
 *   2. DEDUP    — if the same meeting was recorded with both tools, keeps one.
 *                 Needs the transcripts, so it runs after downloading them and
 *                 before spending a model call.
 *   3. SUMMARIZE— asks Claude for the structured summary and writes the note
 *                 with deterministic frontmatter. New people get a person note
 *                 with its own questions. Open questions go to Grokbot.
 *
 * Finally `sync-crm` rebuilds the person side (meeting tables, counters).
 *
 * State lives here and not in the model, so a meeting is never summarized
 * twice by accident. Metadata (date, duration, participants) is computed in
 * code, not written by the model.
 *
 * Usage:
 *   ./bin/process-meetings.mjs [--since ISO] [--limit N] [--dry-run] [--force] [--recover k,k]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as userConfig, requireConfig } from "../lib/config.mjs";
import { closeAll } from "../lib/mcp-client.mjs";
import { createSources } from "../lib/sources/index.mjs";
import { localDate } from "../lib/sources/transcript.mjs";
import { contentSignature, findDuplicate } from "../lib/dedup.mjs";
import { dumpUnparsed, listLines, renderPrompt, runClaude, takeBlock } from "../lib/claude.mjs";
import { loadEnv, notifyMeetingQuestions, notifyPersonReview } from "../lib/grokbot.mjs";
import {
  MAX_ROUNDS, addCorrection, alreadyAnswered, askedRounds, harvest, moveLog, renderLog,
} from "../lib/answers.mjs";
import { NOTE_STATUS, extractAnswers, isAnswered, renderQuestionsBlock } from "../lib/questions.mjs";
import { KIND, recordFailure as noteFailure, retryStatus as retryStatusOf } from "../lib/retries.mjs";
import {
  DIRS, asList, findAmbiguousNames, listNotes, loadTopicsInUse, normalizeName, personContext,
  readNote, sanitizeTitle, stripGenerated, vaultProperNames, yamlList, yamlString,
} from "../lib/vault.mjs";
import {
  addToDictionary, fixNames, loadDictionary, parseCorrections, renderDictionary, validateCorrections,
} from "../lib/proper-names.mjs";
import { EDITABLE_KEYS, createPersonNote, meetingsAbout, personNotesToReview, rewritePersonNote } from "../lib/person-note.mjs";
import { PERSON_SECTIONS, enabledSections } from "../lib/person-questions.mjs";
import { sync as syncCrm } from "./sync-crm.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What is personal (vault, aliases, timezone, sources) comes from config.json
// via lib/config.mjs. The values after the blank line are tuning knobs that
// rarely need changing.
const CONFIG = {
  vaultDir: userConfig.vaultPath,
  notesSubdir: userConfig.folders.meetings,
  model: userConfig.model,
  claudeBin: userConfig.claudePath,
  timezone: userConfig.timezone,
  ownerName: userConfig.ownerName,
  language: userConfig.language,
  sources: userConfig.sources,
  sourcePriority: userConfig.sourcePriority,
  // How the owner appears in transcripts. Without this list they would be
  // linked as a participant of every one of their own meetings.
  ownerAliases: [userConfig.ownerName, ...userConfig.aliases].filter(Boolean),

  // At most this many meetings summarized per run. Caps spending if many show
  // up at once; the rest are picked up by the next run.
  maxPerRun: 5,
  // At most this many person notes rewritten per run.
  maxPersonReviewsPerRun: 5,
  // Transcripts downloaded per run. Higher than maxPerRun because downloading
  // is free and dedup needs to see them all together.
  maxCollectPerRun: 12,
  // How many days of already processed meetings to check for duplicates.
  dedupWindowDays: 2,

  // How long to keep retrying a meeting whose transcript isn't there yet,
  // counted from when the meeting ended (a meeting shows up in the listing as
  // soon as recording starts, so counting attempts from then would burn them
  // while the call is still going).
  //
  // That's only for "the source hasn't transcribed it yet". If what fails is
  // our side (Claude, parsing, the MCP), it keeps retrying until
  // `processRetryHours`, with exponential backoff. See lib/retries.mjs.
  retryHours: 24,
  processRetryHours: 7 * 24,
  // When moving last_check forward, step back this margin, because a meeting
  // can appear in the listing a few minutes after it ended.
  //
  // Wispr's `since` filters by **start** time (docs/wispr-mcp.md), so a long
  // meeting leaves the window before it ends. What really saves it is
  // `state.pending`, which remembers it after seeing it once; this wider
  // margin is the safety net in case state is lost.
  lookbackMinutes: { fathom: 45, wispr: 12 * 60 },
  // First run with no state: how far back to look.
  firstRunLookbackHours: 6,
  logRetentionDays: 30,
  lockStaleMinutes: 45,
  // A meeting queued for redo whose transcript can't be fetched is dropped
  // after this many tries.
  maxRedoAttempts: 5,

  // How long to wait for the model. A 90-minute meeting is ~1,350 turns.
  // Raising it doesn't risk overlapping runs: the lock serializes them, and a
  // run that takes longer than the launchd interval just makes the next one
  // skip.
  claudeTimeoutMs: 30 * 60_000,
};

const PATHS = {
  state: path.join(ROOT, "state", "state.json"),
  lock: path.join(ROOT, "state", ".lock"),
  logs: path.join(ROOT, "logs"),
  prompt: path.join(ROOT, "prompts", "summarize.md"),
  personPrompt: path.join(ROOT, "prompts", "person.md"),
  // Transcripts of notes waiting for answers. Gitignored, and deleted as soon
  // as the note is complete.
  transcripts: path.join(ROOT, "state", "transcripts"),
};

// --------------------------------------------------------------------------
// Logging
// --------------------------------------------------------------------------

let logStream = null;

function log(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  console.log(line);
  logStream?.write(line + "\n");
}

const info = (m) => log("INFO", m);
const warn = (m) => log("WARN", m);
const error = (m) => log("ERROR", m);

function openLog() {
  fs.mkdirSync(PATHS.logs, { recursive: true });
  const file = path.join(PATHS.logs, `${localDate(new Date(), CONFIG.timezone)}.log`);
  logStream = fs.createWriteStream(file, { flags: "a" });
}

function rotateLogs() {
  const cutoff = Date.now() - CONFIG.logRetentionDays * 86_400_000;
  for (const name of fs.readdirSync(PATHS.logs)) {
    if (!name.endsWith(".log")) continue;
    // launchd's own logs are launchd's: it opens them in append mode, and
    // deleting one mid-run would leave the descriptor pointing at nothing.
    if (name.startsWith("launchd.")) continue;
    const full = path.join(PATHS.logs, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
    } catch {
      /* can't delete it: no reason to fail the run */
    }
  }
}

const today = () => localDate(new Date(), CONFIG.timezone);

// --------------------------------------------------------------------------
// State
// --------------------------------------------------------------------------

/**
 * `processed`: meetings with a note (or dropped as duplicates), by key
 * (`fathom:123`, `wispr:<uuid>`). `pending`: meetings seen and not processed
 * yet. `failed`: last failure per key. `redo`: meetings to summarize again
 * because a person-note answer proved their note wrong. `sources`: each
 * source's own clock.
 */
function loadState() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(PATHS.state, "utf8"));
  } catch { /* first run */ }
  return {
    sources: raw.sources ?? {},
    processed: raw.processed ?? {},
    pending: raw.pending ?? {},
    failed: raw.failed ?? {},
    redo: raw.redo ?? {},
  };
}

function saveState(state) {
  const payload = {
    version: 3,
    sources: state.sources,
    processed: pruneSignatures(state.processed),
    pending: state.pending,
    failed: state.failed,
    redo: state.redo,
  };
  fs.mkdirSync(path.dirname(PATHS.state), { recursive: true });
  // Atomic write: if the process dies halfway, the old state survives.
  const tmp = `${PATHS.state}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n");
  fs.renameSync(tmp, PATHS.state);
}

/**
 * Content signatures are only needed to dedup against recent meetings.
 * Keeping them forever would make the state grow without bound, so they are
 * dropped once the meeting leaves the window.
 */
function pruneSignatures(processed) {
  const cutoff = new Date(Date.now() - (CONFIG.dedupWindowDays + 1) * 86_400_000);
  const limit = localDate(cutoff, CONFIG.timezone);
  const out = {};
  for (const [key, value] of Object.entries(processed)) {
    out[key] = value.date && value.date < limit ? { ...value, tokens: undefined } : value;
  }
  return out;
}

/** A processed meeting (or one dropped as a duplicate) is never touched again. */
function isProcessed(state, ref, force) {
  return !force && Boolean(state.processed[ref.key]);
}

/** `kind` decides which retry window applies (lib/retries.mjs). */
function recordFailure(state, key, reason, kind) {
  return noteFailure(state.failed, key, reason, kind);
}

/**
 * Builds the ref of a meeting from its key and whatever is known about it.
 *
 * A meeting to rescue or redo no longer shows up in any listing, so its ref
 * can't be rediscovered: it comes from what was saved, and whatever is missing
 * gets filled in by the transcript itself when it is fetched by id.
 */
function refFromKey(state, key, fm = {}) {
  const saved = state.pending[key];
  if (saved) return { ...saved };

  const cut = key.indexOf(":");
  if (cut < 1) return null;
  const p = state.processed[key] ?? {};
  return {
    source: key.slice(0, cut),
    id: key.slice(cut + 1),
    key,
    title: String(fm.original_title ?? ""),
    date: p.date ?? (fm.date ? String(fm.date) : null),
    url: String(fm.recording_url ?? ""),
    startedAt: p.started_at ?? null,
    endedAt: p.ended_at ?? null,
    attendeeEmails: p.emails ?? [],
    recordedBy: null,
    externalRef: null,
    hasTranscript: null,
    finalized: null,
  };
}

/**
 * Records a meeting as seen, so processing it doesn't depend on seeing it
 * again.
 *
 * Wispr's listing filters by start time, so a long meeting leaves the window
 * before it ends. Saving the whole ref the first time it shows up is what
 * makes it get processed anyway.
 */
function rememberPending(state, ref) {
  const previous = state.pending[ref.key];
  state.pending[ref.key] = { ...ref, firstSeen: previous?.firstSeen ?? new Date().toISOString() };
  return !previous;
}

/** Whether a pending meeting deserves a try in this run. See lib/retries.mjs. */
function retryStatus(state, entry) {
  return retryStatusOf(entry, state.failed[entry.key], {
    retryHours: CONFIG.retryHours,
    processRetryHours: CONFIG.processRetryHours,
  });
}

// --------------------------------------------------------------------------
// Lock
// --------------------------------------------------------------------------

/**
 * Keeps the lock's mtime fresh while the run is alive.
 *
 * `lockStaleMinutes` means "nobody has shown signs of life for this long". If
 * the mtime were only set when the lock is created, a run longer than that
 * would let the next one in, and two processes would end up writing notes and
 * `state.json` at once. With summaries that can take half an hour each, that
 * is not hypothetical.
 */
let heartbeat = null;

function startHeartbeat() {
  heartbeat = setInterval(() => {
    try { fs.utimesSync(PATHS.lock, new Date(), new Date()); } catch { /* already released */ }
  }, 60_000);
  // Must not be the only thing keeping the process alive.
  heartbeat.unref();
}

function acquireLock() {
  fs.mkdirSync(path.dirname(PATHS.lock), { recursive: true });
  try {
    fs.mkdirSync(PATHS.lock);
    fs.writeFileSync(path.join(PATHS.lock, "pid"), String(process.pid));
    startHeartbeat();
    return true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;

    const ageMs = Date.now() - fs.statSync(PATHS.lock).mtimeMs;
    if (ageMs < CONFIG.lockStaleMinutes * 60_000) return false;

    warn(`Stale lock (${Math.round(ageMs / 60_000)} min without a heartbeat); breaking it and going on.`);
    releaseLock();
    fs.mkdirSync(PATHS.lock);
    fs.writeFileSync(path.join(PATHS.lock, "pid"), String(process.pid));
    startHeartbeat();
    return true;
  }
}

function releaseLock() {
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  fs.rmSync(PATHS.lock, { recursive: true, force: true });
}

// --------------------------------------------------------------------------
// Claude
// --------------------------------------------------------------------------

function claude(prompt) {
  return runClaude(prompt, {
    bin: CONFIG.claudeBin,
    model: CONFIG.model,
    timeoutMs: CONFIG.claudeTimeoutMs,
    cwd: ROOT,
  });
}

// --------------------------------------------------------------------------
// People
// --------------------------------------------------------------------------

/**
 * Reads the person notes and builds the roster sent to the model, plus the
 * alias index for the deterministic pre-match.
 */
function loadRoster() {
  const people = [];
  const byName = new Map(); // normalized → note name

  for (const file of listNotes(DIRS.people)) {
    const name = path.basename(file, ".md");
    let fm;
    try { fm = readNote(file).fm; } catch { continue; }
    const aliases = asList(fm.aliases).map(String);
    people.push({ name, aliases, fm });
    for (const key of [name, ...aliases]) byName.set(normalizeName(key), name);
  }
  return { people, byName };
}

function renderRoster(people) {
  if (!people.length) return "_(the vault has no person notes yet)_";
  return people
    .map((p) => {
      const also = p.aliases.length ? ` (also: ${p.aliases.join(", ")})` : "";
      const what = [p.fm.role, p.fm.company].filter(Boolean).join(", ");
      const rel = p.fm.relationship ? ` · ${p.fm.relationship}` : "";
      const desc = `${what}${rel}`.replace(/^ · /, "");
      return `- **${p.name}**${also}${desc ? ` — ${desc}` : ""}`;
    })
    .join("\n");
}

// A one- or two-letter alias would fire on any word.
const MIN_NAME_LENGTH = 3;

// Cap on the deep context. Above it, the least-named people are dropped: the
// transcript is what has to dominate the prompt.
const MAX_CONTEXT_CHARS = 80_000;

// --------------------------------------------------------------------------
// Incomplete notes: when nobody knows who spoke
//
// Wispr often doesn't identify speakers and emits them as `Speaker 2`,
// `Speaker 3`. Fathom does something similar when someone joins with a
// company account instead of their own name. A detailed note in that case
// attributes things to nobody, or to the wrong person, and looks confident.
//
// Instead those meetings get a deliberately short note that shows the problem,
// with questions for the owner. When the questions are answered, the pipeline
// redoes the note in full with the missing information.
// --------------------------------------------------------------------------

/**
 * Decides which shape the note is written in.
 *
 * `brief` is for a single unidentified speaker: no attribution is needed,
 * since there is obviously one person on the other side. `brief-with-speakers`
 * is for several, where it matters who said what, so the owner can recognize
 * them by what they said.
 */
function noteMode(transcript, unresolved, properNames) {
  const anonymous = [...(transcript.anonymous ?? [])];

  // A speaker whose name is a company the vault knows is not a person: it is
  // someone who joined with the organization's account.
  const known = new Set(properNames.map((n) => normalizeName(n)));
  const accounts = unresolved.filter((p) => known.has(normalizeName(p)));

  const unidentified = [...anonymous, ...accounts];
  if (!unidentified.length) return { mode: "complete", unidentified };
  return { mode: unidentified.length === 1 ? "brief" : "brief-with-speakers", unidentified };
}

/**
 * The instructions that change with whether we know who spoke.
 *
 * In the brief modes the note does NOT attempt the usual detail: without
 * knowing who said what, a detailed note sounds sure and is misattributed,
 * which is worse than a short, honest one.
 */
function renderNoteMode({ mode, unidentified }, answers) {
  const owner = CONFIG.ownerName;
  if (answers) {
    return [
      `This meeting was summarized before and there were open questions. **${owner} has answered**:`,
      "below is **everything** known from their answers, from every round, plus any",
      "corrections that came from their person notes. Now write the **complete, detailed**",
      "note like any other: every section, topics developed and people resolved.",
      "",
      `What ${owner} answered is **authoritative**: it outweighs anything you would deduce`,
      "from the transcript. If they say Speaker 2 is Dana, it's Dana. If a correction says",
      "something was attributed to the wrong person, attribute it to the right one.",
      "",
      "**Their answers correct the transcript.** If they say \"it's Zentrix, not Centrics\",",
      "only the corrected version goes in the note, everywhere, even if the transcript says",
      "otherwise. The mistranscribed version appears nowhere.",
      "",
      "**Don't ask any of this again**, not even worded differently: if a doubt is covered",
      "by an answer below, it's settled.",
      "",
      `### ${owner}'s answers and corrections`,
      "",
      answers,
    ].join("\n");
  }

  if (mode === "complete") {
    return "**Complete** note: every speaker is identified. Write the usual detailed summary, with every section.";
  }

  const common = [
    "⚠️ **Nobody knows who spoke in this meeting.** The source did not identify:",
    "",
    ...unidentified.map((h) => `- \`${h}\``),
    "",
    "So this note is **not the usual detailed one**. A detailed note without knowing who",
    "said what ends up with invented attributions, and that is worse than a short note.",
    `It will be marked as pending: ${owner} will say who each one is and then it gets`,
    "redone in full.",
    "",
  ];

  if (mode === "brief") {
    return [
      ...common,
      "**There is a single unidentified person**, so there's no need to separate who said",
      "what: there is obviously one person on the other side.",
      "",
      "Write:",
      "",
      "- `## Summary`: **2 or 3 paragraphs** about what was discussed and concluded.",
      "  Content, not attribution.",
      "- `## Topics`: a bullet list of the subjects that came up, one line each.",
      "  **No subsections or development.**",
      "- **Nothing else.** No decisions, next steps or ideas: without knowing who",
      "  committed to what, a next step with an owner is an invention.",
    ].join("\n");
  }

  return [
    ...common,
    `**There are ${unidentified.length} unidentified people**, so it does matter who said what:`,
    `it's what will let ${owner} recognize them.`,
    "",
    "Write:",
    "",
    "- `## Summary`: **2 or 3 paragraphs** about what was discussed. Refer to people by",
    "  their label (`Speaker 2`), never by a name you are guessing.",
    "- `## Who said what`: **one bullet per unidentified speaker**, with the most",
    "  distinctive things they said — whatever best helps recognize them. Quote if you can.",
    "  Example: `- **Speaker 2**: said they're leaving Northwind and were offered a",
    "  raise to stay.`",
    "- `## Topics`: one-line bullets with the subjects that came up.",
    "- **Nothing else.** No decisions, next steps or ideas.",
  ].join("\n");
}

/** How many questions may be asked, depending on the round the note is in. */
function renderQuestionLimit(answers, canAsk) {
  if (!answers) return "**At most 5 questions**, and only ones that would change what the note says.";
  if (!canAsk) {
    return [
      "**This note has no rounds of questions left: don't ask anything.** Return the",
      "questions block empty. If something is still unclear, leave it out or write it",
      "without claiming more than is known.",
    ].join("\n");
  }
  return [
    "This is the **last** chance to ask about this note. Ask only if something",
    "**essential** is missing that the answers don't cover; when in doubt, don't ask and",
    "close the note as complete. At most 3.",
  ].join("\n");
}

/**
 * What the prompt asks for, enforced in code: no questions if the note is out
 * of rounds, and never a question the log already answers.
 */
function filterQuestions(questions, answersLog, canAsk, label) {
  if (!questions.length) return questions;
  if (!canAsk) {
    warn(`${label}: the model proposed ${questions.length} question(s) but there are no rounds left; dropping them and closing the note as complete.`);
    return [];
  }
  return questions.filter((q) => {
    const previous = alreadyAnswered(q, answersLog);
    if (previous) warn(`${label}: dropping "${q}": already answered ("${previous.question}").`);
    return !previous;
  });
}

const transcriptFile = (key) => path.join(PATHS.transcripts, `${key.replace(/[^a-z0-9-]/gi, "_")}.json`);

/** Saves the transcript so the note can be redone without downloading it again. */
function saveTranscript(key, ref, transcript) {
  fs.mkdirSync(PATHS.transcripts, { recursive: true });
  fs.writeFileSync(transcriptFile(key), JSON.stringify({ key, ref, transcript }, null, 2));
}

function readSavedTranscript(key) {
  try {
    return JSON.parse(fs.readFileSync(transcriptFile(key), "utf8"));
  } catch {
    return null;
  }
}

/** Deleted as soon as the note is complete: it's raw meeting content. */
function deleteSavedTranscript(key) {
  try { fs.unlinkSync(transcriptFile(key)); return true; } catch { return false; }
}

/**
 * Proper names with their correct spelling. First the dictionary, which also
 * says how they are NOT spelled; then the ones the vault knows from person
 * notes and projects that the dictionary doesn't have.
 */
function renderProperNames(dictionary, names) {
  const inDictionary = new Set(dictionary.map((e) => normalizeName(e.correct)));
  const rest = names.filter((n) => !inDictionary.has(normalizeName(n)));
  if (!dictionary.length && !rest.length) return "_(none recorded)_";
  return [renderDictionary(dictionary), ...rest.map((n) => `- **${n}**`)].filter(Boolean).join("\n");
}

/** What to do with the corrections block, depending on whether there are answers. */
function renderCorrections(answers) {
  const owner = CONFIG.ownerName;
  if (!answers) {
    return `This note has no answers from ${owner} yet: return the \`---CORRECTIONS---\` block **empty**.`;
  }
  return [
    `Go through ${owner}'s answers. Every time they **correct how a name is spelled** (a person,`,
    "company or product the transcript got wrong: \"it was Jay, not Jane\", \"it's Zentrix,",
    "not Centrics\"), add a line to the `---CORRECTIONS---` block. It goes into the",
    "proper-names dictionary so the next meeting comes out right.",
    "",
    `- Only spelling corrections ${owner} made. Don't deduce them yourself.`,
    "- The wrong version must be **written exactly as in the transcript**.",
    "- If it's already listed that way in the proper names above, don't repeat it.",
    `- If ${owner} corrected no name, return the block empty.`,
  ].join("\n");
}

/** First-name collisions, so the model doesn't pick blindly. */
function renderAmbiguous(ambiguous) {
  if (!ambiguous.length) return "_(none: no two person notes share a first name)_";
  return [
    "These notes **share a first name**. If the transcript says only the first name and",
    "nothing else tells them apart, **don't pick**: use `ignore` and explain the ambiguity",
    "in `reason`. A wrong link pollutes the note of someone who wasn't there.",
    "",
    ...ambiguous.map((a) => `- **${a.first}** → ${a.notes.join(" · ")}`),
  ].join("\n");
}

/** Topics in use, so the model reuses instead of inventing. */
function renderTopics(topics) {
  if (!topics.length) return "_(the vault has no topics yet)_";
  return topics.map((t) => `\`${t}\``).join(" · ");
}

const SECTION_HINTS = {
  pending: "what was left open with them",
  next_step: "the next concrete move with them",
  money: "amounts, percentages or terms agreed with them",
  brings: "what they bring or help with",
  before_you_talk: "something to keep in mind next time",
  sensitive: "something delicate that was said and is not to be shared",
};

/** The optional sections a new person note can get, for the prompt. */
function renderNewPersonSections() {
  const sections = enabledSections();
  return {
    list: sections.length ? sections.map((s) => `\`${s.id}\``).join(", ") : "there are none",
    keys: sections.map((s) => `,\n     "${s.id}": "<${SECTION_HINTS[s.id] ?? s.title} — or ''>"`).join(""),
  };
}

/**
 * Which people from the roster are named in the transcript.
 *
 * Answers "who is being talked about here" in Node, without a model call: the
 * same map of names and aliases the pre-match uses, searched as whole words
 * in the normalized text. Sorted by how often they appear, which is what the
 * context is trimmed by if it gets too long.
 */
function detectNamed(text, byName, sourceId) {
  const plain = normalizeName(text);
  const own = new Set(ownerAliasesFor(sourceId).map(normalizeName));
  const count = new Map();

  for (const [key, note] of byName) {
    if (key.length < MIN_NAME_LENGTH || own.has(key)) continue;
    const re = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
    const times = (plain.match(re) ?? []).length;
    if (times) count.set(note, (count.get(note) ?? 0) + times);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([note]) => note);
}

/**
 * The deep context of the people in this meeting: each one's note, trimmed.
 * It's what makes the summary understand what's being discussed instead of
 * paraphrasing the transcript.
 */
function renderContext(names, label) {
  const blocks = [];
  let used = 0;
  let dropped = 0;

  for (const name of names) {
    const ctx = personContext(name);
    if (!ctx) continue;
    const block = [
      `### ${ctx.name}`,
      ctx.facts.length ? ctx.facts.map((d) => `- ${d}`).join("\n") : null,
      ctx.body || null,
    ].filter(Boolean).join("\n\n");

    if (used + block.length > MAX_CONTEXT_CHARS) { dropped++; continue; }
    blocks.push(block);
    used += block.length;
  }

  if (dropped) warn(`${label}: the context didn't fit; left out ${dropped} of the least-named person note(s).`);
  if (!blocks.length) return "_(none of the people in this meeting has a note yet)_";
  return blocks.join("\n\n---\n\n");
}

/** How the owner appears in a source: the global aliases plus that source's own. */
function ownerAliasesFor(sourceId) {
  return [...CONFIG.ownerAliases, ...(CONFIG.sources[sourceId]?.aliases ?? [])];
}

/**
 * Resolves what needs no judgment: drops the owner and matches exactly
 * against names and aliases. The model only gets the rest, which is where
 * reading the conversation is really needed.
 */
function preMatch(speakers, byName, sourceId) {
  const resolved = [];
  const own = new Set(ownerAliasesFor(sourceId).map(normalizeName));
  const unresolved = [];

  for (const s of speakers) {
    const n = normalizeName(s);
    if (own.has(n)) continue;
    const note = byName.get(n);
    if (note) resolved.push(note);
    else unresolved.push(s);
  }
  return { resolved: [...new Set(resolved)], unresolved };
}

/**
 * Checks what the model returned against the vault. The model proposes; the
 * code decides. A `match` to a note that doesn't exist is dropped instead of
 * writing a broken link.
 */
function validatePeople(decision, byName, warnings) {
  const linked = [];
  const created = [];
  const mentioned = [];

  for (const p of decision.people ?? []) {
    if (p.action === "match") {
      const note = byName.get(normalizeName(p.note ?? ""));
      if (note) linked.push(note);
      else warnings.push(`match dropped: there is no person note "${p.note}" (speaker: ${p.speaker})`);
      continue;
    }

    if (p.action === "new") {
      const name = sanitizeTitle(p.note ?? p.speaker ?? "");
      if (!name) {
        warnings.push(`new person with no usable name (speaker: ${p.speaker})`);
        continue;
      }
      // If it already exists under another name or alias, it's a match.
      const existing = byName.get(normalizeName(name));
      if (existing) {
        linked.push(existing);
        warnings.push(`"${name}" already existed as "${existing}": treated as a match`);
        continue;
      }
      const relationship = Array.isArray(p.relationship) ? p.relationship.join(", ") : p.relationship;
      created.push({
        name,
        role: String(p.role ?? "").trim(),
        company: String(p.company ?? "").trim(),
        location: String(p.location ?? "").trim(),
        relationship: String(relationship ?? "").trim(),
        description: String(p.description ?? "").trim(),
        sections: Object.fromEntries(PERSON_SECTIONS.map((s) => [s.id, String(p[s.id] ?? "").trim()])),
      });
      linked.push(name);
      continue;
    }

    if (p.action !== "ignore") warnings.push(`unknown action "${p.action}" for speaker ${p.speaker}`);
  }

  for (const m of decision.mentioned ?? []) {
    const note = byName.get(normalizeName(m));
    if (note) mentioned.push(note);
    else warnings.push(`mention dropped: "${m}" has no person note`);
  }

  return {
    linked: [...new Set(linked)],
    created,
    mentioned: [...new Set(mentioned)].filter((m) => !linked.includes(m)),
  };
}

// --------------------------------------------------------------------------
// Building the note
// --------------------------------------------------------------------------

/**
 * Avoids overwriting a note that already exists with another origin (a
 * hand-written note with the same title, a backfill over the same dates).
 * Nothing in the vault gets lost.
 */
function uniquePath(absolute, expected) {
  if (!fs.existsSync(absolute) || absolute === expected) return absolute;
  for (let n = 2; n < 50; n++) {
    const alt = absolute.replace(/\.md$/, ` -${n}.md`);
    if (!fs.existsSync(alt)) return alt;
  }
  throw new Error(`Could not find a free file name for ${absolute}`);
}

function buildNote({ source, meeting, transcript, title, summary, topics, body, people, mentioned, unidentified = [], questions = [], status = null }) {
  const link = (n) => `[[${n}]]`;

  const frontmatter = [
    "---",
    "type: meeting",
    `date: ${meeting.date}`,
    `duration_min: ${transcript.durationMin}`,
    // Raw names are kept: they're the source data and let you audit by hand
    // whether people were resolved wrong.
    `participants: [${transcript.speakers.map(yamlString).join(", ")}]`,
    `people: ${yamlList(people.map(link))}`,
    `mentioned: ${yamlList(mentioned.map(link))}`,
    `summary: ${yamlString(summary)}`,
    `topics: [${(topics ?? []).join(", ")}]`,
    `source: ${source.id}`,
    `recording_id: ${yamlString(meeting.id)}`,
    `recording_url: ${meeting.url ?? ""}`,
    `original_title: ${yamlString(meeting.title ?? "")}`,
    "origin: auto",
    // The contract with whoever answers the questions: `pending-answer` means
    // something is unresolved; once answered (status flipped to `answered`, or
    // every question answered) this script redoes the note. A note without the
    // field is a normal note with nothing pending.
    ...(status ? [`note_status: ${status}`] : []),
    ...(unidentified.length ? [`unresolved_speakers: [${unidentified.map(yamlString).join(", ")}]`] : []),
    "tags: [meeting]",
    "---",
    "",
  ].join("\n");

  const header = [
    `# ${title}`,
    "",
    `**Date:** ${meeting.date}  `,
    `**Duration:** ${transcript.durationMin} min  `,
    `**Participants:** ${people.length ? people.map(link).join(", ") : transcript.speakers.join(", ")}  `,
    ...(mentioned.length ? [`**Talked about:** ${mentioned.map(link).join(", ")}  `] : []),
    ...(meeting.url ? [`**Recording:** [Open in ${source.label}](${meeting.url})`] : []),
    "",
    ...(status === NOTE_STATUS.pending && unidentified.length ? [incompleteCallout(unidentified), ""] : []),
    "",
  ].join("\n");

  const tail = questions.length ? `\n---\n\n${renderQuestionsBlock(questions)}\n` : "";
  return `${frontmatter}${header}${body.trim()}\n${tail}`;
}

/** The callout that explains why this note isn't the usual detailed one. */
function incompleteCallout(unidentified) {
  return [
    "> [!warning] Incomplete note — information missing",
    `> The source didn't identify ${unidentified.map((h) => `\`${h}\``).join(", ")}, so this summary is **brief on purpose**:`,
    "> without knowing who said what, the usual detail would come with invented attributions.",
    "> Answer the questions at the end and the note gets redone in full.",
  ].join("\n");
}

/**
 * Splits the model's answer into title, summary line, topics, body and the
 * people/questions/corrections blocks. The people block is optional: if it
 * fails to parse, the note is written anyway without links and the log says
 * so. Losing the links can be fixed by hand and `sync-crm`; losing the note
 * can't.
 */
function parseModelOutput(text) {
  let cleaned = text.trim().replace(/^```(?:markdown)?\s*\n?/, "").replace(/\n?```$/, "");

  // The prompt says no text before, but sometimes the model starts by
  // announcing what it'll do. The summary after it is fine: throwing away a
  // good summary over one extra line is throwing away a whole run.
  const start = cleaned.search(/^TITLE:/m);
  if (start > 0) cleaned = cleaned.slice(start);

  const match = cleaned.match(
    /^TITLE:\s*(.+?)\s*\n(?:SUMMARY:\s*(.*?)\s*\n)?(?:TOPICS:\s*(.*?)\s*\n)?-{3,}BODY-{3,}\s*\n([\s\S]+)$/,
  );
  if (!match) {
    // Without the raw answer there's no way to know whether the model strayed
    // from the format, was cut off, or returned something else.
    const dump = dumpUnparsed(PATHS.logs, cleaned);
    throw new Error(
      `The model's answer doesn't have the expected TITLE/---BODY--- format ` +
      `(${cleaned.length} chars; saved to ${path.relative(ROOT, dump)})`,
    );
  }

  const title = match[1].trim().replace(/^["']|["']$/g, "");
  const summary = (match[2] ?? "").trim().replace(/^["']|["']$/g, "");
  // Topics are normalized here instead of trusting the model with the format:
  // lowercase, no spaces, no duplicates.
  const topics = [...new Set(
    (match[3] ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}-]/gu, ""))
      .filter(Boolean),
  )].slice(0, 6);

  let rest = match[4];
  const corrections = takeBlock(rest, "CORRECTIONS");
  rest = corrections.rest;
  const questions = takeBlock(rest, "QUESTIONS");
  rest = questions.rest;
  const people = takeBlock(rest, "PEOPLE");
  const body = people.rest.trim();

  let decision = null;
  let peopleWarning = null;
  if (people.content === null) {
    peopleWarning = "the model didn't return the ---PEOPLE--- block; the note has no links";
  } else {
    try {
      decision = JSON.parse(people.content.trim());
    } catch (err) {
      peopleWarning = `could not parse the people block (${err.message}); the note has no links`;
    }
  }

  if (!title) throw new Error("The model returned an empty title");
  if (body.length < 100) throw new Error("The model returned a suspiciously short body");

  return {
    title, summary, topics, body, decision, peopleWarning,
    questions: listLines(questions.content, 5),
    corrections: parseCorrections(corrections.content),
  };
}

/** Adds the spelling corrections the owner made to the dictionary, after checking them. */
function learnCorrections(corrections, { answers, source, label }) {
  if (!corrections.length) return;
  const { accepted, rejected } = validateCorrections(corrections, { answers, source });
  for (const r of rejected) warn(`${label}: not adding "${r.correct}" to the dictionary: ${r.reason}.`);
  const r = addToDictionary(accepted, { today: today() });
  for (const a of r.added) info(`${label}: dictionary += ${a.correct} (not: ${a.variants.join(", ")}) in ${a.section}.`);
  for (const a of r.extended) info(`${label}: dictionary: ${a.correct} gets ${a.variants.join(", ")} as a wrong spelling.`);
  for (const c of r.conflicts) warn(`${label}: dictionary: ${c}; check it by hand in ${userConfig.folders.properNames}.`);
}

/** Vault-relative path of each meeting note, by title, to link notifications to their notes. */
function meetingResolver() {
  const byTitle = new Map(
    listNotes(DIRS.meetings, { recursive: true }).map((f) => [path.basename(f, ".md"), path.relative(CONFIG.vaultDir, f)]),
  );
  return (title) => byTitle.get(title) ?? null;
}

// --------------------------------------------------------------------------
// Phase P: person notes with answers
//
// A person note created from a meeting gets questions. Once they're answered,
// Claude rewrites the note with the answers as authoritative facts, keeping
// what they don't contradict. An answer can also prove meeting notes wrong
// ("that wasn't Rob, it was Sam"): those meetings get the correction in their
// answers log and are queued in `state.redo`, so phase 0 redoes them from
// their transcript in this same run.
// --------------------------------------------------------------------------

function parsePersonOutput(text) {
  let rest = text.trim().replace(/^```(?:markdown)?\s*\n?/, "").replace(/\n?```$/, "");
  const blocks = {};
  for (const name of ["MEETING-FIXES", "CORRECTIONS", "QUESTIONS", "BODY", "PERSON"]) {
    const b = takeBlock(rest, name);
    blocks[name] = b.content;
    rest = b.rest;
  }
  if (blocks.PERSON === null || blocks.BODY === null) {
    const dump = dumpUnparsed(PATHS.logs, text, "unparsed-person");
    throw new Error(`The model's answer has no ---PERSON--- or ---BODY--- block (saved to ${path.relative(ROOT, dump)})`);
  }

  let person;
  try {
    person = JSON.parse(blocks.PERSON.trim());
  } catch (err) {
    throw new Error(`Could not parse the ---PERSON--- block: ${err.message}`);
  }

  let fixes = [];
  if (blocks["MEETING-FIXES"]) {
    try {
      fixes = JSON.parse(blocks["MEETING-FIXES"].trim()).fixes ?? [];
    } catch { /* checked by the caller: no fixes is the safe default */ }
  }

  const body = blocks.BODY.trim().replace(/^#\s+.+\n+/, "");
  if (body.length < 20) throw new Error("The model returned a suspiciously short person note");

  const fields = {};
  for (const key of Object.keys(EDITABLE_KEYS)) if (key in person) fields[key] = person[key];

  return {
    name: sanitizeTitle(String(person.name ?? "")),
    fields,
    body,
    questions: listLines(blocks.QUESTIONS, 5),
    corrections: parseCorrections(blocks.CORRECTIONS),
    fixes: Array.isArray(fixes) ? fixes : [],
  };
}

function renderMeetingsForPerson(meetings) {
  if (!meetings.length) return "_(no meeting notes link this person yet)_";
  const MAX = 10_000;
  return meetings
    .map((m) => {
      const body = m.body.length > MAX ? `${m.body.slice(0, MAX)}\n\n[…cut]` : m.body;
      return `### ${m.title}\n\n_${m.attended ? "Attended" : "Mentioned"} · ${m.date}_\n\n${body}`;
    })
    .join("\n\n---\n\n");
}

async function reviewPeople(state, { dryRun }) {
  const ready = personNotesToReview();
  if (!ready.length) return { cost: 0, reviewed: 0 };
  info(`${ready.length} person note(s) with answers to rewrite.`);
  if (dryRun) {
    for (const r of ready) info(`[dry-run] Would rewrite the person note ${r.name}.`);
    return { cost: 0, reviewed: 0 };
  }

  const template = fs.readFileSync(PATHS.personPrompt, "utf8");
  let cost = 0;
  let reviewed = 0;

  for (const { file, note, name } of ready.slice(0, CONFIG.maxPersonReviewsPerRun)) {
    const label = `person ${name}`;
    const key = `person:${name}`;
    try {
      const relative = path.relative(CONFIG.vaultDir, file);
      const { log: answersLog, added } = harvest(key, [
        { origin: relative, date: fs.statSync(file).mtime.toISOString(), body: note.body },
      ]);
      if (added) info(`${label}: logged ${added} new round(s) of answers.`);
      const answers = renderLog(answersLog);
      if (!answers || !extractAnswers(note.body).length) {
        warn(`${label}: marked as answered but no answer found in the note; leaving it as is.`);
        continue;
      }
      const canAsk = askedRounds(answersLog) < MAX_ROUNDS;

      const meetings = meetingsAbout(name);
      const { people } = loadRoster();
      const dictionary = loadDictionary();
      const prompt = renderPrompt(template, {
        OWNER_NAME: CONFIG.ownerName,
        LANGUAGE: CONFIG.language,
        PERSON_NAME: name,
        PERSON_NOTE: [
          "```yaml",
          note.raw ?? "",
          "```",
          "",
          stripGenerated(note.body).replace(/^> \[!warning\][^\n]*\n(?:>.*\n?)*/m, "").trim(),
        ].join("\n"),
        ANSWERS: answers,
        MEETINGS: renderMeetingsForPerson(meetings),
        ROSTER: renderRoster(people.filter((p) => p.name !== name)),
        PROPER_NAMES: renderProperNames(dictionary, vaultProperNames()),
        SECTIONS: enabledSections().map((s) => `\`## ${s.title}\``).join(", ") || "(none)",
        QUESTION_LIMIT: canAsk
          ? "If something **essential** is still missing that the answers don't cover, you may ask at most 3 more questions; when in doubt, don't ask."
          : "**No rounds of questions left: don't ask anything.** Return the questions block empty.",
      });

      info(`${label}: rewriting with the answers (${askedRounds(answersLog)} round(s))…`);
      const { text, costUsd } = await claude(prompt);
      cost += costUsd;
      const out = parsePersonOutput(text);

      const meetingsText = meetings.map((m) => m.body).join("\n");
      learnCorrections(out.corrections, { answers, source: `${note.text}\n${meetingsText}`, label });
      const dictionaryNow = loadDictionary();
      const questions = filterQuestions(out.questions, answersLog, canAsk, label);

      const result = rewritePersonNote(file, {
        name: out.name || name,
        fields: out.fields,
        body: fixNames(out.body, dictionaryNow).text,
        questions,
      }, { today: today(), log });
      info(`${label}: rewritten → ${path.relative(CONFIG.vaultDir, result.file)}${questions.length ? ` with ${questions.length} new question(s)` : ", review done"} (previous version in ${path.relative(CONFIG.vaultDir, result.archived)}).`);
      if (result.renamed) {
        info(`${label}: renamed to ${result.name}; links updated in ${result.linksFixed} note(s).`);
        moveLog(key, `person:${result.name}`);
      }

      // Meeting notes the answers prove wrong get redone from their transcript.
      for (const fix of out.fixes) {
        const meeting = meetings.find((m) => m.title === String(fix.note ?? "").trim());
        const correction = String(fix.correction ?? "").trim();
        if (!meeting || !correction) {
          warn(`${label}: ignoring a meeting fix for "${fix.note}": not one of this person's meeting notes, or no correction text.`);
          continue;
        }
        if (!meeting.key) {
          warn(`${label}: "${meeting.title}" has no source/recording_id; can't redo it. Correction: ${correction}`);
          continue;
        }
        addCorrection(meeting.key, {
          origin: `person:${result.name}`,
          pairs: [{ question: `Correction from the person note [[${result.name}]]`, answer: correction }],
        });
        state.redo[meeting.key] = { reason: `answers on [[${result.name}]]`, at: new Date().toISOString(), attempts: 0 };
        info(`${label}: queued "${meeting.title}" to be redone: ${correction}`);
      }

      if (questions.length) {
        await notifyPersonReview({
          file: path.relative(CONFIG.vaultDir, result.file),
          note: readNote(result.file),
          resolveNote: meetingResolver(),
        }, { log });
      }
      reviewed++;
    } catch (err) {
      error(`${label}: rewrite failed: ${err.message}. It stays as is and is retried next run.`);
    }
  }
  return { cost, reviewed };
}

// --------------------------------------------------------------------------
// Phase 0: meeting notes to redo
//
// Closes the loop of notes with questions: answered notes are redone in full
// with the transcript that was saved (or fetched again from the source), and
// so are the meetings that phase P queued.
// --------------------------------------------------------------------------

/** Meeting notes in the vault waiting to be redone with their answers. */
function answeredMeetingNotes() {
  const out = [];
  for (const file of listNotes(DIRS.meetings, { recursive: true })) {
    let note;
    try { note = readNote(file); } catch { continue; }
    if (!isAnswered(note.fm, note.body)) continue;

    const sourceId = String(note.fm.source ?? "").trim();
    const id = String(note.fm.recording_id ?? "").trim();
    if (!sourceId || !id) {
      warn(`${path.basename(file)}: answered but has no source or recording_id; can't redo it.`);
      continue;
    }
    if (!extractAnswers(note.body).length) {
      warn(`${path.basename(file)}: marked as answered but no answer found; leaving it as is.`);
      continue;
    }
    out.push({ file, note, key: `${sourceId}:${id}`, sourceId });
  }
  return out;
}

/** The transcript of a meeting to redo: the saved one, or fetched again by id. */
async function transcriptForRedo(source, ref) {
  const saved = readSavedTranscript(ref.key);
  if (saved) return { ref: { ...ref, ...saved.ref }, transcript: saved.transcript };

  const available = await source.isAvailable();
  if (!available.ok) throw new Error(`${source.label} not available: ${available.reason}`);
  const transcript = await source.getTranscript(ref);
  if (!source.isReady(transcript)) throw new Error(source.notReadyReason(transcript));
  if (!ref.url && transcript.url) ref.url = transcript.url;
  if (!ref.date) ref.date = localDate(transcript.startedAt ?? new Date(), CONFIG.timezone);
  return { ref, transcript };
}

/**
 * The meetings to summarize again before looking for new ones. They skip
 * dedup, which already ran when their first note was written.
 */
async function gatherRedos(sources, state) {
  const out = [];
  const sourceOf = (id) => sources.find((s) => s.id === id);

  for (const { file, note, key, sourceId } of answeredMeetingNotes()) {
    const source = sourceOf(sourceId);
    if (!source) {
      warn(`${path.basename(file)}: source "${sourceId}" is not enabled; can't redo it.`);
      continue;
    }
    try {
      const ref = refFromKey(state, key, note.fm);
      out.push({ source, key, ...(await transcriptForRedo(source, ref)), redo: false });
    } catch (err) {
      warn(`${path.basename(file)}: answered, but its transcript isn't available (${err.message}); retrying next run.`);
    }
  }

  for (const [key, request] of Object.entries(state.redo)) {
    if (out.some((o) => o.key === key)) continue;
    const source = sourceOf(key.split(":")[0]);
    const notePath = state.processed[key]?.note;
    let fm = {};
    try { if (notePath) fm = readNote(path.join(CONFIG.vaultDir, notePath)).fm; } catch { /* moved by hand */ }
    if (!source) {
      warn(`${key}: queued to be redone (${request.reason}) but its source is not enabled.`);
      continue;
    }
    try {
      const ref = refFromKey(state, key, fm);
      out.push({ source, key, ...(await transcriptForRedo(source, ref)), redo: true });
    } catch (err) {
      request.attempts = (request.attempts ?? 0) + 1;
      if (request.attempts >= CONFIG.maxRedoAttempts) {
        error(`${key}: dropping the redo (${request.reason}) after ${request.attempts} tries: ${err.message}. The correction is still in its answers log.`);
        delete state.redo[key];
      } else {
        warn(`${key}: can't fetch the transcript to redo it (${err.message}); retrying next run.`);
      }
    }
  }
  return out;
}

/**
 * Moves into the persistent log everything answered about this meeting, in
 * any version of its note: the current one and the archived ones.
 *
 * Runs before rewriting, because redoing the note overwrites the current
 * version (or archives it under another name) and its answers with it.
 */
function harvestMeetingAnswers(ref, source, state) {
  const versions = [];
  const add = (file) => {
    try {
      const note = readNote(file);
      if (String(note.fm.recording_id ?? "").trim() !== String(ref.id)) return;
      versions.push({
        origin: path.relative(CONFIG.vaultDir, file),
        date: fs.statSync(file).mtime.toISOString(),
        body: note.body,
      });
    } catch { /* an unreadable version can't stop the note */ }
  };

  const current = state.processed[ref.key]?.note;
  if (current) add(path.join(CONFIG.vaultDir, current));

  const tag = `(${source.fileTag(ref)})`;
  try {
    for (const name of fs.readdirSync(DIRS.archive)) {
      if (name.endsWith(".md") && name.includes(tag)) add(path.join(DIRS.archive, name));
    }
  } catch { /* no archive, no old rounds to recover */ }

  return harvest(ref.key, versions);
}

// --------------------------------------------------------------------------
// Phase 1: collection
// --------------------------------------------------------------------------

/** Where to start looking, for a given source. */
function windowStart(sourceId, state, args) {
  if (args.since) return args.since;

  const clock = state.sources[sourceId] ?? {};
  if (clock.last_check) {
    const margin = CONFIG.lookbackMinutes[sourceId] ?? 45;
    return new Date(new Date(clock.last_check).getTime() - margin * 60_000).toISOString();
  }

  // A source that never ran starts from now, not from the past: history is
  // brought in by hand with --since, deciding the spend.
  if (clock.enabled_since) return clock.enabled_since;
  return new Date(Date.now() - CONFIG.firstRunLookbackHours * 3_600_000).toISOString();
}

/**
 * Downloads everything pending from every source. Free: no model involved.
 *
 * Each source has its own try/catch: Wispr being down can't leave Fathom's
 * meetings unprocessed.
 */
async function collect(sources, state, args, runStartedAt) {
  const candidates = [];
  let sourcesOk = 0;

  for (const source of sources) {
    const firstTime = !state.sources[source.id];
    state.sources[source.id] ??= { last_check: null, enabled_since: runStartedAt };
    if (firstTime) info(`${source.label}: first run; starting from now (use --since to bring in history).`);

    try {
      const available = await source.isAvailable();
      if (!available.ok) {
        warn(`${source.label}: not available — ${available.reason}. Skipping it.`);
        state.sources[source.id].last_error = available.reason;
        continue;
      }

      const rescues = args.recover
        .map((k) => refFromKey(state, k))
        .filter((r) => r && r.source === source.id);

      let refs;
      if (args.recover.length) {
        if (!rescues.length) { sourcesOk++; continue; }
        info(`${source.label}: rescuing ${rescues.length} meeting(s) by id: ${rescues.map((r) => r.key).join(", ")}`);
        refs = rescues;
      } else {
        const since = windowStart(source.id, state, args);
        info(`${source.label}: looking for meetings since ${since}`);
        refs = await source.listMeetings(since, { maxPages: 3 });
        info(`${source.label}: returned ${refs.length} meeting(s) in the window.`);
      }

      // Record before filtering: a meeting seen once no longer depends on
      // showing up in the listing again.
      const seenNow = new Set(refs.map((r) => r.key));
      if (!args.dryRun) {
        for (const ref of refs) {
          if (isProcessed(state, ref, args.force)) continue;
          if (rememberPending(state, ref)) info(`${source.label}: new meeting queued → ${ref.key}`);
        }
      }

      // Work on the queue, not on what the listing returned.
      const queue = args.recover.length || args.dryRun
        ? refs.filter((ref) => args.recover.length || !isProcessed(state, ref, args.force))
        : Object.values(state.pending).filter((e) => e.source === source.id);

      const toFetch = [];
      for (const ref of queue) {
        // A rescue is a decision made by hand: neither the retry window nor
        // the listing's signal applies, which is exactly what blocked it.
        if (args.recover.length) { toFetch.push(ref); continue; }
        if (isProcessed(state, ref, args.force)) { delete state.pending[ref.key]; continue; }

        const { attempt, expired, reason } = retryStatus(state, ref);
        if (expired) {
          error(`${ref.date} / ${ref.key}: abandoned — ${reason}. Last error: ${state.failed[ref.key]?.reason ?? "unknown"}. Rescue it with --recover ${ref.key}.`);
          // `reason` is kept: it's the last real error.
          state.failed[ref.key] = {
            ...(state.failed[ref.key] ?? {}),
            abandoned: true,
            abandon_reason: reason,
            abandoned_at: new Date().toISOString(),
          };
          delete state.pending[ref.key];
          continue;
        }
        if (!attempt) { info(`${ref.date} / ${ref.key}: ${reason}; leaving it for next run.`); continue; }

        // The listing already says whether there's a transcript: no need to
        // spend the paginated fetch to be told no again. Only for what the
        // listing just confirmed: a meeting out of the window keeps in
        // `pending` the state of the day it was seen, and trusting it would
        // mean never retrying it.
        if (seenNow.has(ref.key) && (ref.hasTranscript === false || ref.finalized === false)) {
          recordFailure(state, ref.key, "transcript-not-ready (the source is still processing it)", KIND.TRANSCRIPT);
          info(`${ref.date} / ${ref.key}: the source doesn't have the transcript yet; retrying next run.`);
          continue;
        }
        toFetch.push(ref);
      }

      const batch = toFetch.slice(0, CONFIG.maxCollectPerRun);
      if (toFetch.length > batch.length) {
        info(`${source.label}: downloading ${batch.length} transcript(s); the other ${toFetch.length - batch.length} wait for next run.`);
      }

      for (const ref of batch) {
        const label = `${ref.date ?? "?"} / ${ref.key}`;
        if (args.dryRun) {
          info(`[dry-run] Would process: ${label} — "${ref.title || "(untitled)"}" — ${ref.url}`);
          continue;
        }

        try {
          const transcript = await source.getTranscript(ref);

          if (!source.isReady(transcript)) {
            const reason = source.notReadyReason(transcript);
            const attempts = recordFailure(state, ref.key, reason, KIND.TRANSCRIPT);
            warn(`${label}: ${reason}. Retrying next run (attempt ${attempts}; abandoned ${CONFIG.retryHours} h after the meeting ended).`);
            continue;
          }

          // In a rescue the ref was built by hand and may lack the date or
          // URL: the source's own answer fills them in.
          if (!ref.date) ref.date = localDate(transcript.startedAt ?? new Date(), CONFIG.timezone);
          if (!ref.url && transcript.url) ref.url = transcript.url;
          if (!ref.startedAt) ref.startedAt = transcript.startedAt ?? null;
          if (!ref.endedAt) ref.endedAt = transcript.endedAt ?? null;

          info(`${label}: ${transcript.segments.length} turns, ${transcript.durationMin} min, participants: ${transcript.speakers.join(", ") || "(none resolved)"}`);
          if (transcript.anonymous?.length) {
            info(`${label}: ${transcript.anonymous.length} unidentified speaker(s) (${transcript.anonymous.join(", ")}); not sent to the model as people.`);
          }
          candidates.push({ source, ref, transcript });
        } catch (err) {
          const attempts = recordFailure(state, ref.key, err.message, KIND.PROCESS);
          error(`${label}: downloading the transcript failed (attempt ${attempts}): ${err.message}`);
        }
      }

      // The clock only moves if discovery worked. If it failed, the next run
      // looks at the same window again. A rescue doesn't look at the listing,
      // so it has nothing to move either.
      if (!args.dryRun && !args.since && !args.recover.length) {
        state.sources[source.id].last_check = runStartedAt;
        state.sources[source.id].last_ok = runStartedAt;
        state.sources[source.id].last_error = null;
      }
      sourcesOk++;
    } catch (err) {
      error(`${source.label}: the source failed (${err.message}). Going on with the others.`);
      state.sources[source.id].last_error = String(err.message).slice(0, 300);
    } finally {
      await source.close();
    }
  }

  return { candidates, sourcesOk };
}

// --------------------------------------------------------------------------
// Phase 2: dedup
// --------------------------------------------------------------------------

/** What dedup needs from a meeting, whether from this run or from state. */
function toCandidate({ ref, transcript }) {
  return {
    key: ref.key,
    source: ref.source,
    date: ref.date,
    durationMin: transcript.durationMin,
    startedAt: ref.startedAt ?? null,
    endedAt: ref.endedAt ?? null,
    speakers: new Set(transcript.speakers.map(normalizeName)),
    emails: new Set(ref.attendeeEmails ?? []),
    tokens: contentSignature(transcript.segments),
  };
}

function recentFromState(state) {
  const cutoff = new Date(Date.now() - CONFIG.dedupWindowDays * 86_400_000);
  const limit = localDate(cutoff, CONFIG.timezone);

  return Object.entries(state.processed)
    // Without a content signature there's nothing to compare against.
    .filter(([, v]) => v.tokens && v.date && v.date >= limit && !v.duplicate_of)
    .map(([key, v]) => ({
      key,
      source: v.source,
      date: v.date,
      durationMin: v.duration_min ?? 0,
      startedAt: v.started_at ?? null,
      endedAt: v.ended_at ?? null,
      speakers: new Set(v.speakers ?? []),
      emails: new Set(v.emails ?? []),
      tokens: new Set(v.tokens),
      note: v.note,
    }));
}

/**
 * Picks which of the collected meetings deserve a note.
 *
 * The one that already has a note always wins; between two from the same
 * run, the higher-priority source. When in doubt both are written: an extra
 * note is deleted in ten seconds, a meeting without a note goes unnoticed.
 */
function dedupe(collected, state) {
  const past = recentFromState(state);
  const winners = [];
  const picked = [];

  for (const item of collected) {
    const cand = toCandidate(item);
    const found = findDuplicate(cand, [...past, ...picked]);

    if (!found) {
      picked.push(cand);
      winners.push({ ...item, cand });
      continue;
    }

    const detail = `${found.other.key} (score ${found.score.toFixed(2)}: ${found.signals.join(", ")})`;

    if (found.ambiguous) {
      warn(`${cand.key}: looks like ${detail} but ${found.reason}. Writing both notes; check by hand.`);
      picked.push(cand);
      winners.push({ ...item, cand });
      continue;
    }

    info(`${cand.key}: duplicate of ${detail}. Not writing a second note.`);
    state.processed[cand.key] = {
      source: cand.source,
      id: item.ref.id,
      duplicate_of: found.other.key,
      note: found.other.note ?? null,
      date: cand.date,
      at: new Date().toISOString(),
      dedup: { score: Number(found.score.toFixed(3)), signals: found.signals },
    };
    delete state.failed[cand.key];
    delete state.pending[cand.key];
  }

  return winners;
}

// --------------------------------------------------------------------------
// Phase 3: summarize
// --------------------------------------------------------------------------

async function summarize({ source, ref, transcript, cand, redo = false }, state, template) {
  const label = `${ref.date} / ${ref.key}`;
  const owner = CONFIG.ownerName;

  // Before rewriting: everything answered about this meeting, in this version
  // and earlier ones, goes into the log. A redone note uses the whole log,
  // not just the latest round.
  const { log: answersLog, added } = harvestMeetingAnswers(ref, source, state);
  if (added) info(`${label}: logged ${added} new round(s) of answers.`);
  const answers = renderLog(answersLog);
  const rounds = askedRounds(answersLog);
  // One more round of questions at most when redoing; a redo triggered by a
  // person-note correction asks nothing (the owner was never asked about it).
  const canAsk = redo ? false : !answers || rounds < MAX_ROUNDS;

  // The roster is reloaded per meeting: if the previous meeting in this run
  // created a person note, this one sees it and matches it instead of
  // duplicating it.
  const { people: roster, byName } = loadRoster();
  const { resolved, unresolved } = preMatch(transcript.speakers, byName, source.id);
  if (resolved.length) info(`${label}: pre-match → ${resolved.join(", ")}`);
  if (unresolved.length) info(`${label}: unresolved → ${unresolved.join(", ")}`);

  // Before asking for the summary, find out who is being talked about and
  // give the model what the vault knows about them.
  const named = detectNamed(transcript.text, byName, source.id);
  const withContext = [...new Set([...resolved, ...named])];
  if (withContext.length) info(`${label}: vault context → ${withContext.join(", ")}`);

  // The dictionary is reloaded per meeting: the previous one in this run may
  // have added what the owner corrected.
  const dictionary = loadDictionary();
  const properNames = [...new Set([...dictionary.map((e) => e.correct), ...vaultProperNames()])];
  // With answers in hand nothing is unidentified anymore: the note is redone
  // in full even if the source still says "Speaker 2".
  const mode = answers ? { mode: "complete", unidentified: [] } : noteMode(transcript, unresolved, properNames);
  if (answers) {
    info(`${label}: redoing the note in full with ${redo ? "a correction from a person note" : `${owner}'s answers`} (${rounds} round(s)${canAsk ? "" : ", no new questions"}).`);
  } else if (mode.mode !== "complete") {
    warn(`${label}: nobody knows who spoke (${mode.unidentified.join(", ")}); writing a brief note and asking.`);
  }

  const newPerson = renderNewPersonSections();
  const prompt = renderPrompt(template, {
    OWNER_NAME: owner,
    LANGUAGE: CONFIG.language,
    SOURCE: source.label,
    DATE: ref.date,
    DURATION: transcript.durationMin,
    PARTICIPANTS: transcript.speakers.join(", ") || "(none identified)",
    ORIGINAL_TITLE: ref.title || "(untitled)",
    OWNER_ALIASES: ownerAliasesFor(source.id).join(", "),
    ROSTER: renderRoster(roster),
    TOPICS_IN_USE: renderTopics(loadTopicsInUse()),
    PROPER_NAMES: renderProperNames(dictionary, properNames),
    CORRECTIONS: renderCorrections(answers),
    NOTE_MODE: renderNoteMode(mode, answers),
    QUESTION_LIMIT: renderQuestionLimit(answers, canAsk),
    AMBIGUOUS_NAMES: renderAmbiguous(findAmbiguousNames()),
    PEOPLE_CONTEXT: renderContext(withContext, label),
    UNRESOLVED_SPEAKERS: unresolved.length
      ? unresolved.map((p) => `- ${p}`).join("\n")
      : "_(none: every speaker was already resolved by name or alias)_",
    NEW_PERSON_SECTIONS: newPerson.list,
    NEW_PERSON_SECTION_KEYS: newPerson.keys,
    TRANSCRIPT: transcript.text,
  });

  info(`${label}: asking ${CONFIG.model} for the summary…`);
  const { text, costUsd, stopReason } = await claude(prompt);
  // `max_tokens` means the answer was cut: the summary will be incomplete
  // even if it parses.
  if (stopReason && stopReason !== "end_turn") warn(`${label}: the model stopped because of "${stopReason}", not end of answer.`);

  const output = parseModelOutput(text);
  if (output.peopleWarning) warn(`${label}: ${output.peopleWarning}`);

  // Spelling the owner corrected goes into the dictionary, so the next
  // meeting doesn't have to ask again.
  if (answers) learnCorrections(output.corrections, { answers, source: transcript.text, label });

  // Final proper-names check: a spelling the dictionary marks as wrong that
  // slipped into the note anyway is fixed here.
  const finalDictionary = loadDictionary();
  const fix = (t) => {
    const r = fixNames(t, finalDictionary);
    for (const c of r.changes) info(`${label}: proper names: ${c.change} (${c.times}×).`);
    return r.text;
  };
  const title = fix(output.title);
  const summary = fix(output.summary);
  const body = fix(output.body);
  const questions = filterQuestions(output.questions, answersLog, canAsk, label);

  const warnings = [];
  const validated = output.decision
    ? validatePeople(output.decision, byName, warnings)
    : { linked: [], created: [], mentioned: [] };
  for (const w of warnings) warn(`${label}: ${w}`);

  const year = ref.date.slice(0, 4);
  const filename = `${ref.date} - ${sanitizeTitle(title)} (${source.fileTag(ref)}).md`;
  const noteTitle = filename.slice(0, -3);

  // An incomplete note doesn't touch the person notes. If nobody knows who
  // spoke, any link is a bet, and a person note created on a bet is worse:
  // it would carry an invented name. Everything is done at once when the
  // questions are answered.
  const pendingAnswer = mode.mode !== "complete" || questions.length > 0;
  const incomplete = mode.mode !== "complete";

  const createdNotes = [];
  if (!incomplete) {
    for (const person of validated.created) {
      const created = createPersonNote(person, { date: ref.date, meetingTitle: noteTitle });
      if (created) {
        info(`${label}: new person note → ${path.relative(CONFIG.vaultDir, created.file)} (${created.questions.length} question(s))`);
        createdNotes.push(created.file);
      }
    }
  } else if (validated.created.length) {
    info(`${label}: not creating the ${validated.created.length} proposed person note(s) until it's known who spoke.`);
  }

  const people = incomplete ? [] : [...new Set([...resolved, ...validated.linked])];
  const mentioned = incomplete ? [] : validated.mentioned.filter((m) => !people.includes(m));
  if (!people.length && !incomplete) {
    warn(`${label}: the note links nobody. Check the person notes and the source aliases in config.json.`);
  }

  if (pendingAnswer) {
    saveTranscript(ref.key, ref, transcript);
    const detail = [
      incomplete ? `${mode.unidentified.length} unidentified speaker(s)` : null,
      questions.length ? `${questions.length} question(s)` : null,
    ].filter(Boolean).join(" and ");
    warn(`${label}: note PENDING (${detail}). Saved the transcript to redo it once answered.`);
  }

  const note = buildNote({
    source, meeting: ref, transcript, title, body, people, mentioned,
    topics: output.topics,
    summary: summary || title,
    unidentified: incomplete ? mode.unidentified : [],
    questions,
    // A redone note is marked `complete` instead of having no field: it shows
    // it went through the question loop.
    status: pendingAnswer ? NOTE_STATUS.pending : (answers ? NOTE_STATUS.complete : null),
  });

  const previous = state.processed[ref.key]?.note;
  const expected = previous ? path.join(CONFIG.vaultDir, previous) : null;
  const absolute = uniquePath(path.join(CONFIG.vaultDir, CONFIG.notesSubdir, year, filename), expected);
  const relative = path.relative(CONFIG.vaultDir, absolute);

  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, note);

  // Open questions go to Grokbot. Never throws: a webhook that's down can't
  // cost the note.
  await notifyMeetingQuestions({ title, date: ref.date, file: relative, text: note }, { log });

  // New person notes have their own questions. After writing the meeting
  // note, so the notification can point to it.
  for (const file of createdNotes) {
    try {
      await notifyPersonReview({
        file: path.relative(CONFIG.vaultDir, file),
        note: readNote(file),
        resolveNote: (t) => (t === noteTitle ? relative : null),
      }, { log });
    } catch (err) {
      warn(`${label}: couldn't read ${path.basename(file)} to notify it (${err.code ?? err.message}).`);
    }
  }

  // When redone, the model may pick another title and so another file name.
  // The previous version is archived instead of deleted: nothing in the
  // vault gets lost.
  if (previous && previous !== relative) {
    try {
      const dest = path.join(DIRS.archive, path.basename(previous));
      fs.mkdirSync(DIRS.archive, { recursive: true });
      fs.renameSync(path.join(CONFIG.vaultDir, previous), dest);
      info(`${label}: previous note archived to ${path.relative(CONFIG.vaultDir, dest)}`);
    } catch {
      warn(`${label}: couldn't archive the previous note ${previous} (moved or renamed by hand?)`);
    }
  }

  state.processed[ref.key] = {
    source: source.id,
    id: ref.id,
    note: relative,
    at: new Date().toISOString(),
    title,
    date: ref.date,
    duration_min: transcript.durationMin,
    started_at: ref.startedAt ?? null,
    ended_at: ref.endedAt ?? null,
    speakers: [...cand.speakers],
    emails: [...cand.emails],
    // To dedup against recordings that arrive later. Pruned once the meeting
    // leaves the window.
    tokens: [...cand.tokens],
  };
  delete state.failed[ref.key];
  delete state.pending[ref.key];
  delete state.redo[ref.key];
  // The saved transcript was only there to redo the note. Once it's complete
  // there's no reason to keep raw meeting content on disk.
  if (!pendingAnswer && deleteSavedTranscript(ref.key)) info(`${label}: deleted the saved transcript.`);
  info(`${label}: note written → ${relative} (US$${costUsd.toFixed(4)})`);
  return costUsd;
}

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { since: null, limit: CONFIG.maxPerRun, dryRun: false, force: false, recover: [] };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--since":
        args.since = argv[++i];
        break;
      case "--limit":
        args.limit = Number(argv[++i]);
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--recover":
        args.recover = String(argv[++i] ?? "").split(",").map((k) => k.trim()).filter(Boolean);
        break;
      case "--help":
      case "-h":
        console.log(`
Usage: process-meetings.mjs [options]

  --since <ISO>   Look for meetings since this date (e.g. 2026-07-25T00:00:00Z)
                  instead of since each source's last saved check.
  --limit <N>     Maximum meetings to summarize in this run (default ${CONFIG.maxPerRun}).
  --dry-run       List what would be processed, without downloading transcripts,
                  calling the model or writing notes. It does query the sources.
  --force         Reprocess meetings even if they are marked as processed.
  --recover <k,k> Rescue abandoned meetings by their state.json key
                  (e.g. wispr:b11644d2-...). Fetched by id, without the listing,
                  so it works even after they left the source's search window.
  -h, --help      Show this help.

Environment:
  MEETING_NOTES_CONFIG=<file>     Use this config file instead of ./config.json.
  MEETING_NOTES_SOURCES=fathom    Use only these sources (comma-separated).
  GROKBOT_WEBHOOK_URL / GROKBOT_WEBHOOK_AUTH
                                  Grokbot webhook for open questions. Read from
                                  .env (see .env.example); if missing, the
                                  notification is skipped.
`);
        process.exit(0);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // Fail before touching logs, locks or sources if the config can't work.
  try {
    requireConfig();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  // .env from the repo root, whatever the cwd (launchd, by hand, etc.).
  loadEnv();
  openLog();
  rotateLogs();

  if (!acquireLock()) {
    info("Another run is in progress; exiting without doing anything.");
    return;
  }

  const state = loadState();
  let notesWritten = 0;
  let totalCost = 0;

  try {
    const runStartedAt = new Date().toISOString();
    const sources = createSources(CONFIG, { onLog: warn });
    if (sources.length) info(`Active sources: ${sources.map((s) => s.label).join(", ")}`);
    else warn("No source is enabled: only answered person notes and the sync will run.");

    // --- Phase P: person notes with answers ---
    const people = await reviewPeople(state, { dryRun: args.dryRun });
    totalCost += people.cost;
    if (!args.dryRun) saveState(state);

    // --- Phase 0: meeting notes to redo ---
    const redos = args.dryRun ? [] : await gatherRedos(sources, state);
    if (redos.length) info(`${redos.length} meeting note(s) to redo in full.`);

    // --- Phase 1: collection ---
    const { candidates, sourcesOk } = await collect(sources, state, args, runStartedAt);

    if (args.dryRun) {
      info("Done (dry-run). No transcript downloaded, nothing written.");
      return;
    }

    if (sources.length && sourcesOk === 0) {
      error("No source answered. Not moving the clocks; the next run retries.");
      process.exitCode = 1;
    }

    // --- Phase 2: dedup ---
    // Redos skip it: it was decided they weren't duplicates when their first
    // note was written.
    const winners = [
      ...redos.map((r) => ({ ...r, cand: toCandidate(r) })),
      ...(candidates.length ? dedupe(candidates, state) : []),
    ];
    saveState(state);

    if (!winners.length) info("No meetings to summarize.");
    else info(`${winners.length} meeting(s) to summarize.`);

    // --- Phase 3: summarize ---
    const batch = winners.slice(0, args.limit);
    if (winners.length > batch.length) {
      info(`Summarizing ${batch.length} in this run; the other ${winners.length - batch.length} wait for next run.`);
    }

    const template = fs.readFileSync(PATHS.prompt, "utf8");
    for (const item of batch) {
      try {
        totalCost += await summarize(item, state, template);
        notesWritten++;
      } catch (err) {
        const attempts = recordFailure(state, item.ref.key, err.message, KIND.PROCESS);
        error(`${item.ref.date} / ${item.ref.key}: failed (attempt ${attempts}): ${err.message}`);
      }
      saveState(state);
    }

    // Rebuilds the meeting tables of each person note. Idempotent, so it runs
    // even if no note was written: it also repairs any half-finished manual
    // edit.
    try {
      const r = syncCrm({ quiet: true });
      info(`Person notes synced: ${r.people} people, ${r.meetings} meetings.`);
      for (const o of r.orphans) warn(`[[${o.person}]] doesn't exist, linked from "${o.meeting}"`);
    } catch (err) {
      error(`sync-crm failed: ${err.message}. The notes were written anyway; run ./bin/sync-crm.mjs by hand.`);
    }

    info(`Done. Notes written: ${notesWritten}. Person notes rewritten: ${people.reviewed}. Cost of this run: US$${totalCost.toFixed(4)}.`);
  } catch (err) {
    error(`Run aborted: ${err.message}`);
    saveState(state);
    process.exitCode = 1;
  } finally {
    await closeAll();
    releaseLock();
    logStream?.end();
  }
}

main().catch(async (err) => {
  error(`Unhandled error: ${err.stack ?? err.message}`);
  await closeAll();
  releaseLock();
  process.exit(1);
});
