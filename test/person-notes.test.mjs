/**
 * Person notes: which questions they get, creating them, rewriting them with
 * answers and renaming them. Run with: npm test
 *
 * Uses a throwaway vault in a temporary folder, configured before the modules
 * that read the config are loaded.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const vault = fs.mkdtempSync(path.join(os.tmpdir(), "vault-"));
fs.mkdirSync(path.join(vault, "People"));
fs.mkdirSync(path.join(vault, "Meetings", "2026"), { recursive: true });
const cfg = path.join(vault, "config.json");
fs.writeFileSync(cfg, JSON.stringify({ vaultPath: vault, ownerName: "Alex", aliases: ["Alex Smith"] }));
process.env.MEETING_NOTES_CONFIG = cfg;

const { questionsFor, enabledSections } = await import("../lib/person-questions.mjs");
const { createPersonNote, rewritePersonNote, meetingsAbout } = await import("../lib/person-note.mjs");
const { readNote } = await import("../lib/vault.mjs");
const { unansweredQuestions } = await import("../lib/questions.mjs");

const MEETING = "2026-03-04 - Northwind pilot kickoff (123)";
fs.writeFileSync(path.join(vault, "Meetings", "2026", `${MEETING}.md`), [
  "---", "type: meeting", "date: 2026-03-04", 'people: ["[[Dana Reyes]]"]', "mentioned: []",
  "source: fathom", 'recording_id: "123"', "---", "# Northwind pilot kickoff", "", "Dana Reyes asked about terms.", "",
].join("\n"));

test("only enabled questions whose field or section is empty", () => {
  const qs = questionsFor({ name: "Dana", fm: { role: "CFO", company: "", aliases: [] }, body: "## Pending\n\nThe contract." });
  assert.ok(!qs.some((q) => /role/.test(q)), "role is known");
  assert.ok(qs.some((q) => /company/.test(q)));
  assert.ok(!qs.some((q) => /pending/i.test(q)), "the Pending section has content");
  assert.ok(qs.includes("Is anything in this note wrong?"));
  assert.ok(!qs.some((q) => /money|sensitive|LinkedIn/i.test(q)), "off by default");

  const toggles = { corrections: true, money: true };
  assert.deepEqual(questionsFor({ name: "Dana", fm: {}, body: "" }, toggles), [
    "Is anything in this note wrong?",
    "Is any money or agreement involved with Dana?",
  ]);
  assert.deepEqual(enabledSections(toggles).map((s) => s.title), ["Money & agreements"]);
});

test("creates a person note with questions for what it doesn't know", () => {
  const r = createPersonNote({
    name: "Dana Reyes", role: "CFO", company: "Northwind", location: "", relationship: "",
    description: "Runs finance at Northwind.", sections: { pending: "Payment terms.", money: "ignored: off" },
  }, { date: "2026-03-04", meetingTitle: MEETING });

  const note = readNote(r.file);
  assert.equal(note.fm.type, "person");
  assert.equal(note.fm.review, true);
  assert.equal(note.fm.note_status, "pending-answer");
  assert.equal(note.fm.since, "2026-03-04");
  assert.ok(!("closeness" in note.fm) && !("cercania" in note.fm));
  assert.match(note.body, /Created from \[\[2026-03-04 - Northwind pilot kickoff \(123\)\]\]/);
  assert.match(note.body, /## Pending\n\nPayment terms\./);
  assert.doesNotMatch(note.body, /Money/);
  assert.match(note.body, /<!-- crm:meetings:start -->/);
  const open = unansweredQuestions(note.body).map((q) => q.text);
  assert.ok(open.includes("Where is Dana Reyes based?"));
  assert.ok(!open.some((q) => /role|company/.test(q)));
  assert.equal(createPersonNote({ name: "Dana Reyes" }, { date: "2026-03-04", meetingTitle: MEETING }), null);

  assert.deepEqual(meetingsAbout("Dana Reyes").map((m) => [m.title, m.key, m.attended]), [[MEETING, "fathom:123", true]]);
});

test("rewrites with the answers, renames and fixes links", () => {
  const file = path.join(vault, "People", "Dana Reyes.md");
  const r = rewritePersonNote(file, {
    name: "Dana Reyes-Ortiz",
    fields: { role: "CFO", location: "Austin", aliases: ["Dee"], channel: ["email"] },
    body: "CFO at Northwind, based in Austin.\n\n## Next step\n\nSend the contract.",
    questions: [],
  }, { today: "2026-03-10" });

  assert.equal(r.renamed, true);
  assert.equal(r.linksFixed, 1);
  assert.ok(!fs.existsSync(file));
  assert.ok(fs.existsSync(r.archived));

  const note = readNote(r.file);
  assert.deepEqual(note.fm.aliases, ["Dee", "Dana Reyes"]);
  assert.equal(note.fm.location, "Austin");
  assert.equal(note.fm.company, "Northwind", "keys the model left out keep their value");
  assert.equal(note.fm.review, false);
  assert.equal(note.fm.note_status, "complete");
  assert.match(note.body, /^\n?# Dana Reyes-Ortiz/);
  assert.doesNotMatch(note.body, /Created automatically|Open questions/);
  assert.match(note.body, /<!-- crm:meetings:start -->/);

  const meeting = fs.readFileSync(path.join(vault, "Meetings", "2026", `${MEETING}.md`), "utf8");
  assert.match(meeting, /\[\[Dana Reyes-Ortiz\]\]/);
});
