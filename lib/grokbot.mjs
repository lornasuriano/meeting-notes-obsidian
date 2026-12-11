/**
 * Webhook to Grokbot, the agent that takes the open questions to the owner
 * and writes their answers back into the note.
 *
 * One webhook, two events, told apart by the `event` field:
 *
 *   - `meeting_questions`: a meeting note has unanswered questions.
 *   - `person_review`: a person note was created (or rewritten) from a meeting
 *     and has unanswered questions.
 *
 * Both carry the vault-relative path of the note and its unanswered questions
 * with the number they have in the note. Whoever answers writes each answer on
 * the `>` line under its question (see lib/questions.mjs); the next pipeline
 * run picks it up.
 *
 * The URL and the Authorization header come from `.env` (GROKBOT_WEBHOOK_URL
 * and GROKBOT_WEBHOOK_AUTH). They are secrets: never logged, not even in error
 * messages.
 *
 * Nothing here may break writing a note: if the configuration is missing or
 * the POST fails, it is logged and the run goes on.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unansweredQuestions } from "./questions.mjs";
import { stripGenerated } from "./vault.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What has already been sent. Gitignored: it holds note paths.
export const SENT_LOG = path.join(ROOT, "state", "grokbot-sent.json");

export const EVENT = Object.freeze({
  meetingQuestions: "meeting_questions",
  personReview: "person_review",
});

const TIMEOUT_MS = 15_000;

/**
 * Loads `.env` from the repo root, wherever the process runs from. Variables
 * already in the environment win. No `.env` is fine: the webhook is skipped
 * later with a warning.
 */
export function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return false;
  try {
    process.loadEnvFile(file);
    return true;
  } catch {
    return false;
  }
}

const posix = (file) => file.split(path.sep).join("/");
const str = (v) => (v == null ? "" : String(v).trim());

/** The `meeting_questions` payload, or null if nothing is unanswered. */
export function meetingPayload({ title, date, file, text }) {
  const questions = unansweredQuestions(text);
  if (!questions.length) return null;
  return { event: EVENT.meetingQuestions, title, date, file: posix(file), questions };
}

/**
 * The `person_review` payload, read from the person note as written, or null
 * if it has nothing unanswered.
 *
 * `resolveNote` turns the title of the meeting the note was created from into
 * its vault path; if it can't, the title stays.
 */
export function personPayload({ file, note, resolveNote = () => null }) {
  const questions = unansweredQuestions(note.body);
  if (!questions.length) return null;

  const name = note.body.match(/^#\s+(.+)$/m)?.[1].trim() ?? path.basename(file, ".md");
  // The "created automatically" callout links the meeting it came from.
  const origin = note.body.match(/Created from \[\[([^\]|]+)/)?.[1].trim() ?? null;

  // The description is the first paragraph after the title that is not a
  // callout, a heading or a separator.
  const afterTitle = stripGenerated(note.body).replace(/^[\s\S]*?^#\s+.*\n/m, "");
  const description = afterTitle
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .find((b) => b && !b.startsWith(">") && !b.startsWith("#") && b !== "---") ?? "";

  return {
    event: EVENT.personReview,
    name,
    file: posix(file),
    created_from: origin ? (resolveNote(origin) ?? origin) : null,
    date: str(note.fm.since),
    role: str(note.fm.role),
    company: str(note.fm.company),
    description,
    questions,
  };
}

/** Same note, same open questions = same notification. */
function signature(payload) {
  const base = JSON.stringify([payload.event, payload.file, payload.questions.map((q) => [q.number, q.text])]);
  return crypto.createHash("sha256").update(base).digest("hex");
}

function readLog(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function writeLog(file, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(log, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/**
 * The POST itself. Never throws and never logs the URL or the header: returns
 * "sent", "no-config" or "error".
 */
async function post(payload, log) {
  const url = process.env.GROKBOT_WEBHOOK_URL?.trim();
  const auth = process.env.GROKBOT_WEBHOOK_AUTH?.trim();
  if (!url || !auth) {
    log("WARN", "Grokbot: GROKBOT_WEBHOOK_URL or GROKBOT_WEBHOOK_AUTH missing in .env; skipping the notification.");
    return "no-config";
  }

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Only the type and code: the full message may contain the URL.
    const cause = err.cause?.code ?? err.name ?? "error";
    log("ERROR", `Grokbot: the POST failed (${cause}); what was written to the vault stays as is.`);
    return "error";
  }

  if (!res.ok) {
    log("ERROR", `Grokbot: the webhook answered HTTP ${res.status}; what was written to the vault stays as is.`);
    return "error";
  }
  return "sent";
}

/**
 * Sends a payload once. The same note with the same open questions is never
 * sent twice; new questions on the same note are. Never throws.
 */
async function notify(payload, { log, dryRun, sentLog }) {
  const hash = signature(payload);
  const sent = readLog(sentLog);
  if (sent[hash]) {
    log("INFO", `Grokbot: the questions of ${payload.file} were already sent; not repeating.`);
    return { action: "already-sent", payload };
  }
  if (dryRun) return { action: "dry-run", payload };

  const action = await post(payload, log);
  if (action !== "sent") return { action, payload };

  sent[hash] = {
    event: payload.event,
    file: payload.file,
    questions: payload.questions.map((q) => q.number),
    at: new Date().toISOString(),
  };
  writeLog(sentLog, sent);
  log("INFO", `Grokbot: sent ${payload.questions.length} question(s) of ${payload.file} (${payload.event}).`);
  return { action: "sent", payload };
}

/**
 * Notifies the open questions of a meeting note. Returns what it did, for the
 * log and the tests. `dryRun` builds the payload without sending it or
 * touching the log; `sentLog` exists for the tests.
 */
export async function notifyMeetingQuestions(note, { log = () => {}, dryRun = false, sentLog = SENT_LOG } = {}) {
  try {
    const payload = meetingPayload(note);
    if (!payload) return { action: "no-questions" };
    return await notify(payload, { log, dryRun, sentLog });
  } catch (err) {
    log("ERROR", `Grokbot: unexpected error building the notification (${err.name}); the note was written anyway.`);
    return { action: "error" };
  }
}

/** Notifies the open questions of a person note. Same contract as above. */
export async function notifyPersonReview(args, { log = () => {}, dryRun = false, sentLog = SENT_LOG } = {}) {
  try {
    const payload = personPayload(args);
    if (!payload) return { action: "no-questions" };
    return await notify(payload, { log, dryRun, sentLog });
  } catch (err) {
    log("ERROR", `Grokbot: unexpected error building the person notification (${err.name}); the note was written anyway.`);
    return { action: "error" };
  }
}
