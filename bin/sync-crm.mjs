#!/usr/bin/env node
/**
 * Reconciles the person notes with the meeting notes: derives the whole
 * "person" side from the meetings.
 *
 * The rule everything follows:
 *
 *   The `people:` frontmatter of a meeting note is the ONLY source of truth
 *   about who attended it. Each person note's meetings table, its mentions
 *   list and its `meeting_count` are DERIVED from it.
 *
 * So this script is idempotent: running it twice in a row changes nothing,
 * and running it after editing anything repairs whatever needs it.
 * `process-meetings.mjs` calls it at the end of every run, and it also works
 * on its own for backfills or repairs.
 *
 * Its footprint is deliberately small. It only writes:
 *   - what is BETWEEN the `crm:meetings:*` and `crm:mentions:*` markers
 *   - `meeting_count` and `shared_topics`
 *   - `last_contact`, but ONLY to move it forward (see updatePersonNote)
 *
 * Everything else belongs to the owner. It never deletes or moves files.
 *
 * Usage:
 *   ./bin/sync-crm.mjs [--dry-run] [--quiet]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { requireConfig } from "../lib/config.mjs";
import { QUESTIONS_HEADING } from "../lib/questions.mjs";
import {
  DIRS, MARKERS, asList, linkTarget, listNotes, readNote, setFrontmatterKey, writeIfChanged,
} from "../lib/vault.mjs";

const COOLING_DAYS = 90;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Collects the meetings and groups them by person, on two axes:
 *
 *   `people`     → attended (the main table of their note)
 *   `mentioned`  → was talked about, but wasn't there
 *
 * The distinction matters: many meetings are between the owner and a
 * partner, talking about clients. Without the second axis, a client who is
 * discussed every week would have an empty table.
 */
function readMeetings() {
  const attended = new Map(); // person note name → [meeting]
  const mentionedIn = new Map();
  const orphans = [];
  const withoutPeople = [];

  for (const file of listNotes(DIRS.meetings, { recursive: true })) {
    const { fm } = readNote(file);
    const fileName = path.basename(file, ".md");

    const people = asList(fm.people);
    const mentioned = asList(fm.mentioned);
    if (people.length === 0) withoutPeople.push(fileName);

    const meeting = {
      file: fileName,
      date: fm.date ? String(fm.date) : "",
      duration: fm.duration_min || null,
      focus: fm.summary || "",
      topics: asList(fm.topics).map((t) => String(t).trim()).filter(Boolean),
    };

    const add = (link, map) => {
      const target = linkTarget(link);
      if (!fs.existsSync(path.join(DIRS.people, `${target}.md`))) {
        orphans.push({ meeting: fileName, person: target });
        return;
      }
      if (!map.has(target)) map.set(target, []);
      map.get(target).push(meeting);
    };

    for (const link of people) add(link, attended);
    // Someone in both lists counts as present.
    const present = new Set(people.map(linkTarget));
    for (const link of mentioned) {
      if (!present.has(linkTarget(link))) add(link, mentionedIn);
    }
  }

  // Newest first. Undated last.
  for (const map of [attended, mentionedIn]) {
    for (const list of map.values()) list.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  }

  return { attended, mentionedIn, orphans, withoutPeople };
}

/** How many topics each person keeps. */
const TOP_TOPICS = 8;

/**
 * A person's strongest topics, from the meetings they appear in.
 *
 * Attending weighs twice as much as being mentioned. With equal weights, a
 * passing mention gave a person topics that have nothing to do with them.
 * Ties go to the topic that showed up most recently, the one most likely to
 * still matter.
 */
function sharedTopics(meetings, mentions) {
  const points = new Map();
  const latest = new Map();

  const sum = (list, weight) => {
    for (const m of list) {
      for (const t of m.topics ?? []) {
        points.set(t, (points.get(t) ?? 0) + weight);
        if ((m.date || "") > (latest.get(t) ?? "")) latest.set(t, m.date || "");
      }
    }
  };
  sum(meetings, 2);
  sum(mentions, 1);

  return [...points.entries()]
    .sort((a, b) => b[1] - a[1] || (latest.get(b[0]) ?? "").localeCompare(latest.get(a[0]) ?? ""))
    .slice(0, TOP_TOPICS)
    .map(([t]) => t);
}

// ---------------------------------------------------------------------------
// Writing the person side
// ---------------------------------------------------------------------------

function meetingsTable(meetings) {
  if (meetings.length === 0) return "_No meetings recorded with this person yet._";
  const rows = meetings.map((m) => {
    const dur = m.duration ? `${m.duration} min` : "—";
    return `| ${m.date || "—"} | [[${m.file}]] | ${dur} | ${m.focus || "—"} |`;
  });
  return ["| Date | Meeting | Duration | Focus |", "|---|---|---|---|", ...rows].join("\n");
}

function mentionsList(meetings) {
  if (meetings.length === 0) return "_Not mentioned in any recorded meeting._";
  return meetings.map((m) => `- ${m.date || "—"} — [[${m.file}]]${m.focus ? ` — ${m.focus}` : ""}`).join("\n");
}

/**
 * Replaces the block between markers; if it doesn't exist, adds the section,
 * before the open-questions block if there is one (so the questions stay at
 * the end) or else at the end. It's the only thing this script touches in the
 * body: everything outside the markers is the owner's.
 */
function putBlock(body, marker, heading, content) {
  const block = `${marker.start}\n${content}\n${marker.end}`;
  const i = body.indexOf(marker.start);
  const j = body.indexOf(marker.end);

  if (i !== -1 && j !== -1 && j > i) {
    return body.slice(0, i) + block + body.slice(j + marker.end.length);
  }
  const section = `## ${heading}\n\n${block}\n`;
  const q = body.search(new RegExp(`^(?:---\\s*\\n+)?${QUESTIONS_HEADING}\\s*$`, "m"));
  if (q !== -1) return `${body.slice(0, q).replace(/\s+$/, "")}\n\n${section}\n${body.slice(q)}`;
  return `${body.replace(/\s+$/, "")}\n\n${section}`;
}

/**
 * Minimal frontmatter for a person note created by hand with no properties.
 * It invents nothing: just what's needed for the person to exist as such,
 * with the rest visible as empty fields to fill in whenever.
 */
const MINIMAL_FRONTMATTER = [
  "type: person",
  "aliases: []",
  "",
  "relationship: ",
  "channel: []",
  "role: ",
  "company: ",
  "location: ",
  "shared_topics: []",
  "",
  "met_through: ",
  "since: ",
  "",
  "email: ",
  "links: []",
  "projects: []",
  "",
  "last_contact: ",
  "meeting_count: 0",
  "origin: manual",
  "review: false",
].join("\n");

function updatePersonNote(file, meetings, mentions) {
  let { raw, body, fm } = readNote(file);

  // A note created by hand with no properties gets the skeleton instead of
  // failing. Creating a file with a name and nothing else must be enough for
  // the person to exist.
  if (raw === null) {
    raw = MINIMAL_FRONTMATTER;
    fm = {};
  }

  // `last_contact` belongs to the owner, not to the script: here it ONLY
  // MOVES FORWARD. It is never moved back or cleared, because the vault
  // doesn't see everything: a call noted by hand last Tuesday is more recent
  // than the last recorded meeting and must survive every run. ISO dates
  // compare fine as strings. Only meetings the person attended count: being
  // talked about is not talking to them.
  const derived = meetings.find((m) => m.date)?.date ?? "";
  const current = fm.last_contact ? String(fm.last_contact) : "";
  const latest = derived > current ? derived : current;

  let newRaw = setFrontmatterKey(raw, "last_contact", latest);
  newRaw = setFrontmatterKey(newRaw, "meeting_count", String(meetings.length));

  // `shared_topics` is derived from the meetings' `topics:`, like
  // `meeting_count`. Editing it by hand would be overwritten. If none of the
  // person's meetings has topics yet, whatever is there stays.
  const topics = sharedTopics(meetings, mentions);
  if (topics.length) newRaw = setFrontmatterKey(newRaw, "shared_topics", `[${topics.join(", ")}]`);

  let newBody = putBlock(body, MARKERS.meetings, "Meetings", meetingsTable(meetings));
  newBody = putBlock(newBody, MARKERS.mentions, "Mentioned in", mentionsList(mentions));

  return writeIfChanged(file, `---\n${newRaw}\n---\n${newBody}`);
}

// ---------------------------------------------------------------------------
// Derived signals
// ---------------------------------------------------------------------------

function daysSince(date) {
  if (!date) return null;
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86_400_000);
}

function coolingDown(people) {
  return people
    .map((p) => ({ ...p, days: daysSince(p.fm.last_contact) }))
    .filter((p) => p.days !== null && p.days > COOLING_DAYS)
    .sort((a, b) => b.days - a.days);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function sync({ dryRun = false, quiet = false } = {}) {
  const say = quiet ? () => {} : (m) => console.log(m);
  const { attended, mentionedIn, orphans, withoutPeople } = readMeetings();

  const people = [];
  let updated = 0;
  const errors = [];

  for (const file of listNotes(DIRS.people)) {
    const name = path.basename(file, ".md");
    if (!dryRun) {
      try {
        if (updatePersonNote(file, attended.get(name) ?? [], mentionedIn.get(name) ?? [])) updated++;
      } catch (err) {
        errors.push(`${name}: ${err.message}`);
      }
    }
    let fm = {};
    try { fm = readNote(file).fm; } catch { /* reported above */ }
    people.push({ name, file, fm });
  }

  const meetingCount = listNotes(DIRS.meetings, { recursive: true }).length;

  say(`\nPerson notes synced — ${people.length} people, ${meetingCount} meetings.`);
  if (dryRun) say("(dry-run: nothing written)");
  else say(`  person notes updated: ${updated}`);

  if (withoutPeople.length) {
    say(`\n⚠️  ${withoutPeople.length} meeting(s) with no \`people:\` in the frontmatter — they appear in no person note:`);
    for (const m of withoutPeople) say(`     · ${m}`);
  }

  if (orphans.length) {
    say(`\n❌ ${orphans.length} link(s) to person notes that don't exist:`);
    for (const o of orphans) say(`     · [[${o.person}]] from "${o.meeting}"`);
    say("     Create the note or fix the link. The sync never invents person notes.");
  }

  const toReview = people.filter((p) => p.fm.review === true);
  if (toReview.length) {
    say(`\n📋 ${toReview.length} person note(s) created automatically, waiting for review:`);
    for (const p of toReview) say(`     · ${p.name}`);
  }

  const cold = coolingDown(people);
  if (cold.length) {
    say(`\n🧊 ${cold.length} person/people with no contact for more than ${COOLING_DAYS} days:`);
    for (const p of cold) say(`     · ${p.name} — ${p.fm.last_contact} (${p.days} days)`);
    say("     Only what's in the vault counts: if you talked some other way, update");
    say("     `last_contact` by hand — the script never moves it back.");
  }

  if (errors.length) {
    say(`\n❌ Errors:`);
    for (const e of errors) say(`     · ${e}`);
  }

  say("");
  return { people: people.length, meetings: meetingCount, orphans, errors };
}

// Runs only when invoked directly, not when process-meetings imports it.
// pathToFileURL, not `file://${argv[1]}`: a repo path with spaces would never match.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const r = sync({ dryRun: process.argv.includes("--dry-run"), quiet: process.argv.includes("--quiet") });
  process.exitCode = r.errors.length ? 1 : 0;
}
