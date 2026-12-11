/**
 * Person notes: creating them when someone new shows up in a meeting, and
 * rewriting them once their questions are answered.
 *
 * What the code owns in a person note: the frontmatter keys listed in
 * `CODE_KEYS`, the blocks between `crm:*` markers (written by sync-crm) and the
 * open-questions block. Everything else is the owner's, except when the owner
 * answers questions: then Claude rewrites the note with the answers, keeping
 * whatever the answers don't contradict, and the previous version is copied to
 * the archive first.
 */

import fs from "node:fs";
import path from "node:path";

import { config } from "./config.mjs";
import { enabledSections, questionsFor } from "./person-questions.mjs";
import { NOTE_STATUS, isAnswered, removeQuestionsBlock, renderQuestionsBlock } from "./questions.mjs";
import {
  DIRS, MARKERS, asList, linkTarget, listNotes, readNote, setFrontmatterKey,
  writeIfChanged, yamlList, yamlScalar,
} from "./vault.mjs";

/** Frontmatter keys Claude may set when it rewrites a person note. */
export const EDITABLE_KEYS = {
  aliases: "list",
  relationship: "text",
  channel: "list",
  role: "text",
  company: "text",
  location: "text",
  met_through: "text",
  email: "text",
  links: "list",
  projects: "list",
};

const personFile = (name) => path.join(DIRS.people, `${name}.md`);

function frontmatter(p, { date, questions }) {
  return [
    "---",
    "type: person",
    `aliases: ${yamlList(p.aliases ?? [])}`,
    "",
    `relationship: ${yamlScalar(p.relationship)}`,
    `channel: ${yamlList(p.channel ?? [])}`,
    `role: ${yamlScalar(p.role)}`,
    `company: ${yamlScalar(p.company)}`,
    `location: ${yamlScalar(p.location)}`,
    "shared_topics: []",
    "",
    `met_through: ${yamlScalar(p.met_through)}`,
    `since: ${date}`,
    "",
    `email: ${yamlScalar(p.email)}`,
    `links: ${yamlList(p.links ?? [])}`,
    `projects: ${yamlList(p.projects ?? [])}`,
    "",
    `last_contact: ${date}`,
    "meeting_count: 0",
    "origin: auto",
    "review: true",
    ...(questions.length ? [`note_status: ${NOTE_STATUS.pending}`] : []),
    "---",
  ].join("\n");
}

function createdCallout(meetingTitle, date, pending) {
  return [
    "> [!warning] Created automatically",
    `> Created from [[${meetingTitle}]] on ${date}. Everything here was inferred from that conversation and **nobody has checked it yet**.`,
    pending
      ? "> Answer the open questions at the end and the note gets rewritten with your answers."
      : "> Once you've checked it, set `review: false`.",
  ].join("\n");
}

function renderSection({ title, text }) {
  // The callout is what marks that this does not leave the vault.
  const warn = title === "Sensitive" ? ["> [!warning] Not for sharing", "> Keep it in mind; don't pass it on.", ""] : [];
  return [`## ${title}`, "", ...warn, text.trim()].join("\n");
}

const emptyBlocks = [
  "## Meetings",
  "",
  MARKERS.meetings.start,
  "_No meetings recorded with this person yet._",
  MARKERS.meetings.end,
  "",
  "## Mentioned in",
  "",
  MARKERS.mentions.start,
  "_Not mentioned in any recorded meeting._",
  MARKERS.mentions.end,
].join("\n");

/**
 * Creates the note of someone who showed up in a meeting and wasn't in the
 * vault. Returns `{ file, questions }`, or null if a note with that name
 * already exists.
 *
 * `person`: `{ name, role, company, location, relationship, description,
 * sections: { <section id>: text } }`, as validated from the model's output.
 */
export function createPersonNote(person, { date, meetingTitle, toggles = config.personQuestions }) {
  const file = personFile(person.name);
  if (fs.existsSync(file)) return null;

  const sections = enabledSections(toggles)
    .map((s) => ({ title: s.title, text: String(person.sections?.[s.id] ?? "").trim() }))
    .filter((s) => s.text);
  const draftBody = sections.map(renderSection).join("\n\n");
  const fields = { ...person, aliases: [], channel: [], links: [], projects: [] };
  const questions = questionsFor({ name: person.name, fm: fields, body: draftBody }, toggles);

  const body = [
    "",
    `# ${person.name}`,
    "",
    createdCallout(meetingTitle, date, questions.length > 0),
    "",
    String(person.description ?? "").trim(),
    "",
    ...sections.flatMap((s) => [renderSection(s), ""]),
    emptyBlocks,
    ...(questions.length ? ["", "---", "", renderQuestionsBlock(questions)] : []),
    "",
  ].join("\n");

  fs.mkdirSync(DIRS.people, { recursive: true });
  fs.writeFileSync(file, frontmatter(fields, { date, questions }) + "\n" + body.replace(/\n{3,}/g, "\n\n"));
  return { file, questions };
}

/** Person notes whose questions have been answered and are waiting to be rewritten. */
export function personNotesToReview() {
  const out = [];
  for (const file of listNotes(DIRS.people)) {
    let note;
    try { note = readNote(file); } catch { continue; }
    if (isAnswered(note.fm, note.body)) out.push({ file, note, name: path.basename(file, ".md") });
  }
  return out;
}

/**
 * The meeting notes where a person attended or was mentioned, newest first.
 * They are the context Claude gets to understand what an answer refers to,
 * and the notes it can ask to have corrected.
 */
export function meetingsAbout(name, { limit = 6 } = {}) {
  const out = [];
  for (const file of listNotes(DIRS.meetings, { recursive: true })) {
    let note;
    try { note = readNote(file); } catch { continue; }
    const attended = asList(note.fm.people).some((l) => linkTarget(l) === name);
    const mentioned = asList(note.fm.mentioned).some((l) => linkTarget(l) === name);
    if (!attended && !mentioned) continue;
    const source = String(note.fm.source ?? "").trim();
    const id = String(note.fm.recording_id ?? "").trim();
    out.push({
      file,
      title: path.basename(file, ".md"),
      date: String(note.fm.date ?? ""),
      attended,
      key: source && id ? `${source}:${id}` : null,
      body: removeQuestionsBlock(note.body).trim(),
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

/** The `## Meetings` and `## Mentioned in` blocks of a body, verbatim, or fresh empty ones. */
function generatedBlocks(body) {
  const grab = (heading, { start, end }) => {
    const i = body.indexOf(start);
    const j = body.indexOf(end);
    if (i === -1 || j < i) return null;
    return `## ${heading}\n\n${body.slice(i, j + end.length)}`;
  };
  const meetings = grab("Meetings", MARKERS.meetings);
  const mentions = grab("Mentioned in", MARKERS.mentions);
  return meetings && mentions ? `${meetings}\n\n${mentions}` : emptyBlocks;
}

/** Copies the current version of a note to the archive before it is rewritten. */
function archiveCopy(file, today) {
  const stamp = new Date().toISOString().slice(11, 16).replace(":", "");
  const dest = path.join(DIRS.archive, `${path.basename(file, ".md")} (before review ${today} ${stamp}).md`);
  fs.mkdirSync(DIRS.archive, { recursive: true });
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * Renames a person note and rewrites every wikilink to it in the meeting and
 * person notes, the way Obsidian would on a rename inside the app. Returns
 * the number of notes whose links changed, or null if the new name is taken.
 */
export function renamePerson(oldName, newName) {
  const from = personFile(oldName);
  const to = personFile(newName);
  if (fs.existsSync(to)) return null;
  fs.renameSync(from, to);

  const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\[\\[((?:[^\\]|#\\n]*/)?)${escaped}(?=[|#\\]])`, "g");
  let changed = 0;
  for (const file of [...listNotes(DIRS.meetings, { recursive: true }), ...listNotes(DIRS.people)]) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    const updated = text.replace(re, (_, prefix) => `[[${prefix}${newName}`);
    if (writeIfChanged(file, updated)) changed++;
  }
  return changed;
}

/**
 * Applies Claude's rewrite of a person note.
 *
 * `result`: `{ name, fields, body, questions }`. `fields` only holds the keys
 * Claude returned; keys it left out keep their value. The code-owned keys
 * (since, last_contact, meeting_count, shared_topics, origin) are never
 * touched here.
 *
 * Returns `{ file, name, renamed, linksFixed, archived }`.
 */
export function rewritePersonNote(file, result, { today, log = () => {} }) {
  const current = readNote(file);
  const oldName = path.basename(file, ".md");
  const archived = archiveCopy(file, today);

  let raw = current.raw ?? "type: person";
  const aliases = new Set(asList(current.fm.aliases).map(String));
  for (const [key, kind] of Object.entries(EDITABLE_KEYS)) {
    if (!(key in result.fields)) continue;
    const v = result.fields[key];
    if (key === "aliases") {
      for (const a of asList(v)) aliases.add(String(a));
      continue;
    }
    raw = setFrontmatterKey(raw, key, kind === "list" ? yamlList(asList(v).map(String)) : yamlScalar(v ?? ""));
  }

  // A new name: the old one stays as an alias, so transcripts that still use
  // it keep matching.
  let name = oldName;
  let renamed = false;
  let linksFixed = 0;
  if (result.name && result.name !== oldName) {
    const changed = renamePerson(oldName, result.name);
    if (changed === null) {
      log("WARN", `${oldName}: the answers say the name is "${result.name}", but a note with that name already exists; keeping "${oldName}" and adding it as an alias.`);
      aliases.add(result.name);
    } else {
      name = result.name;
      renamed = true;
      linksFixed = changed;
      aliases.add(oldName);
    }
  }
  aliases.delete(name);
  raw = setFrontmatterKey(raw, "aliases", yamlList([...aliases]));

  const pending = result.questions.length > 0;
  raw = setFrontmatterKey(raw, "review", pending ? "true" : "false");
  raw = setFrontmatterKey(raw, "note_status", pending ? NOTE_STATUS.pending : NOTE_STATUS.complete);

  // While questions remain, the "created automatically" callout stays: the
  // note still isn't checked.
  const origin = current.body.match(/Created from \[\[([^\]|]+)\]\] on (\d{4}-\d{2}-\d{2})/);
  const callout = pending && origin ? createdCallout(origin[1], origin[2], true) : null;

  const body = [
    "",
    `# ${name}`,
    "",
    ...(callout ? [callout, ""] : []),
    result.body.trim(),
    "",
    generatedBlocks(current.body),
    ...(pending ? ["", "---", "", renderQuestionsBlock(result.questions)] : []),
    "",
  ].join("\n").replace(/\n{3,}/g, "\n\n");

  const target = personFile(name);
  fs.writeFileSync(target, `---\n${raw}\n---\n${body}`);
  return { file: target, name, renamed, linksFixed, archived };
}
