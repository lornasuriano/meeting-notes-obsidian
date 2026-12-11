/**
 * The Grokbot webhook: one URL, two events. Run with: npm test
 * The webhook is a local HTTP server; the sent-log goes to a temporary folder.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { meetingPayload, notifyMeetingQuestions, notifyPersonReview, personPayload } from "../lib/grokbot.mjs";
import { renderQuestionsBlock } from "../lib/questions.mjs";
import { parseFrontmatter, splitNote } from "../lib/vault.mjs";

const FILE = "Meetings/2026/2026-03-04 - Northwind pilot kickoff (123).md";
const questions = renderQuestionsBlock(["Who is Speaker 2, the one leaving Acme?", "Is the pilot budget 20k or 25k?"]);
const answered = questions.replace(/^>$/m, "> Dana Reyes.").replace(/^>$/m, "> 25k.");
const unanswered = `# Northwind pilot kickoff\n\nBody.\n\n---\n\n${questions}\n`;
const half = `# Northwind pilot kickoff\n\nBody.\n\n---\n\n${questions.replace(/^>$/m, "> Dana Reyes.")}\n`;
const meeting = (text) => ({ title: "Northwind pilot kickoff", date: "2026-03-04", file: FILE, text });

const personText = [
  "---",
  "type: person",
  "role: CFO",
  "company: Northwind",
  "since: 2026-03-04",
  "review: true",
  "note_status: pending-answer",
  "---",
  "",
  "# Dana Reyes",
  "",
  "> [!warning] Created automatically",
  "> Created from [[2026-03-04 - Northwind pilot kickoff (123)]] on 2026-03-04. Everything here was inferred.",
  "",
  "Runs finance at Northwind. Asked about payment terms.",
  "",
  "---",
  "",
  renderQuestionsBlock(["Where is Dana Reyes based?", "Is anything in this note wrong?"]),
  "",
].join("\n");
const asNote = (text) => {
  const { raw, body } = splitNote(text);
  return { text, raw, body, fm: parseFrontmatter(raw) };
};

let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grokbot-")); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sentLog = (name) => path.join(tmp, `${name}.json`);

test("a note with everything answered sends nothing", () => {
  assert.equal(meetingPayload(meeting(answered)), null);
});

test("meeting_questions: only the unanswered ones, with their number", () => {
  const p = meetingPayload(meeting(half));
  assert.equal(p.event, "meeting_questions");
  assert.equal(p.file, FILE);
  assert.deepEqual(p.questions, [{ number: 2, text: "Is the pilot budget 20k or 25k?" }]);
});

test("person_review: who, from which meeting, and the open questions", () => {
  const p = personPayload({
    file: "People/Dana Reyes.md",
    note: asNote(personText),
    resolveNote: (t) => (t === "2026-03-04 - Northwind pilot kickoff (123)" ? FILE : null),
  });
  assert.deepEqual(p, {
    event: "person_review",
    name: "Dana Reyes",
    file: "People/Dana Reyes.md",
    created_from: FILE,
    date: "2026-03-04",
    role: "CFO",
    company: "Northwind",
    description: "Runs finance at Northwind. Asked about payment terms.",
    questions: [
      { number: 1, text: "Where is Dana Reyes based?" },
      { number: 2, text: "Is anything in this note wrong?" },
    ],
  });
});

test("dry-run builds the payload without sending or logging", async () => {
  const r = await notifyMeetingQuestions(meeting(unanswered), { dryRun: true, sentLog: sentLog("dry") });
  assert.equal(r.action, "dry-run");
  assert.deepEqual(r.payload.questions.map((q) => q.number), [1, 2]);
  assert.ok(!fs.existsSync(sentLog("dry")));
});

test("sends once, doesn't repeat, and survives failures and missing config", async (t) => {
  const received = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(status).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());

  const logs = [];
  const log = (level, m) => logs.push(`${level} ${m}`);
  const reg = sentLog("send");
  const url = `http://127.0.0.1:${server.address().port}/secret-hook`;
  const previous = { u: process.env.GROKBOT_WEBHOOK_URL, a: process.env.GROKBOT_WEBHOOK_AUTH };
  t.after(() => {
    process.env.GROKBOT_WEBHOOK_URL = previous.u ?? "";
    process.env.GROKBOT_WEBHOOK_AUTH = previous.a ?? "";
  });

  // No config: warns and skips, without logging it as sent.
  process.env.GROKBOT_WEBHOOK_URL = "";
  process.env.GROKBOT_WEBHOOK_AUTH = "";
  assert.equal((await notifyMeetingQuestions(meeting(unanswered), { log, sentLog: reg })).action, "no-config");

  process.env.GROKBOT_WEBHOOK_URL = url;
  process.env.GROKBOT_WEBHOOK_AUTH = "Bearer secret-token";

  // HTTP 500: logged, doesn't throw, not recorded.
  status = 500;
  assert.equal((await notifyMeetingQuestions(meeting(unanswered), { log, sentLog: reg })).action, "error");

  status = 200;
  assert.equal((await notifyMeetingQuestions(meeting(unanswered), { log, sentLog: reg })).action, "sent");
  const last = received.at(-1);
  assert.equal(last.headers.authorization, "Bearer secret-token");
  assert.equal(last.headers["content-type"], "application/json");
  assert.equal(last.body.event, "meeting_questions");

  // Same note, same questions: not repeated.
  assert.equal((await notifyMeetingQuestions(meeting(unanswered), { log, sentLog: reg })).action, "already-sent");
  assert.equal(received.length, 2);

  // Different open questions on the same note: sent.
  assert.equal((await notifyMeetingQuestions(meeting(half), { log, sentLog: reg })).action, "sent");

  // A person note goes to the same webhook with its own event.
  const r = await notifyPersonReview({ file: "People/Dana Reyes.md", note: asNote(personText) }, { log, sentLog: reg });
  assert.equal(r.action, "sent");
  assert.equal(received.at(-1).body.event, "person_review");

  // Server down: doesn't throw.
  process.env.GROKBOT_WEBHOOK_URL = "http://127.0.0.1:1/x";
  assert.equal((await notifyMeetingQuestions(meeting(unanswered + " "), { log, sentLog: sentLog("down") })).action, "error");

  // Secrets never show up in the log.
  for (const l of logs) {
    assert.ok(!l.includes("secret-token") && !l.includes("secret-hook") && !l.includes("127.0.0.1"), l);
  }
});
