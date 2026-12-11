#!/usr/bin/env node
/**
 * Builds (and optionally sends) Grokbot notifications for notes already in the
 * vault. Useful to test the webhook without waiting for the pipeline, or to
 * notify notes that were waiting before the webhook was configured.
 *
 * Each note is notified once per set of open questions (see lib/grokbot.mjs),
 * so running this twice sends nothing new.
 *
 * Usage:
 *   ./bin/grokbot-notify.mjs --dry-run                 show the payloads of every note with open questions
 *   ./bin/grokbot-notify.mjs                           send them
 *   ./bin/grokbot-notify.mjs [--dry-run] <note.md> …   only these notes
 *
 * Paths can be absolute or relative to the vault (e.g. "People/Dana Reyes.md").
 */

import path from "node:path";

import { requireConfig } from "../lib/config.mjs";
import { loadEnv, notifyMeetingQuestions, notifyPersonReview } from "../lib/grokbot.mjs";
import { DIRS, VAULT, listNotes, readNote } from "../lib/vault.mjs";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const requested = argv.filter((a) => !a.startsWith("--"));

if (argv.includes("--help") || argv.includes("-h")) {
  console.log("Usage: grokbot-notify.mjs [--dry-run] [<note.md> …]");
  process.exit(0);
}

try {
  requireConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
loadEnv();
const log = (level, m) => console.error(`[${level}] ${m}`);

// The meeting a person note was created from is linked by title; this finds its path.
const meetings = listNotes(DIRS.meetings, { recursive: true });
const byTitle = new Map(meetings.map((f) => [path.basename(f, ".md"), path.relative(VAULT, f)]));
const resolveNote = (title) => byTitle.get(title) ?? null;

const files = requested.length
  ? requested.map((a) => (path.isAbsolute(a) ? a : path.join(VAULT, a)))
  : [...meetings, ...listNotes(DIRS.people)];

for (const file of files) {
  let note;
  try {
    note = readNote(file);
  } catch (err) {
    log("ERROR", `Can't read ${file}: ${err.code ?? err.message}`);
    process.exitCode = 1;
    continue;
  }

  const relative = path.relative(VAULT, file);
  const r = String(note.fm.type ?? "") === "person"
    ? await notifyPersonReview({ file: relative, note, resolveNote }, { log, dryRun })
    : await notifyMeetingQuestions({
      title: note.body.match(/^#\s+(.+)$/m)?.[1].trim() ?? path.basename(file, ".md"),
      date: String(note.fm.date ?? ""),
      file: relative,
      text: note.text,
    }, { log, dryRun });

  if (r.action === "no-questions" && !requested.length) continue;
  console.error(`[INFO] ${relative}: ${r.action}`);
  if (dryRun && r.payload) console.log(JSON.stringify(r.payload, null, 2));
}
