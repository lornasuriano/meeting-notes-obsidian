/**
 * The persistent answers log. Run with: npm test
 * The log goes to a temporary folder.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { addCorrection, alreadyAnswered, askedRounds, harvest, moveLog, renderLog } from "../lib/answers.mjs";
import { renderQuestionsBlock } from "../lib/questions.mjs";

const KEY = "fathom:12345";
const note = (pairs) => {
  let i = 0;
  const answers = pairs.map(([, a]) => a);
  return renderQuestionsBlock(pairs.map(([q]) => q)).replace(/^>$/gm, () => {
    const a = answers[i++];
    return a ? `> ${a}` : ">";
  });
};

const round1 = note([
  ["Who is Speaker 2, the one who said \"let me know when there's progress, I'm in for a small check\"?", "That's Gabe, a friend of Sam Ortiz."],
  ["Who is behind Centrics, the company that copied the landing page?", "It's Zentrix, not Centrics. It belongs to Sam Ortiz."],
]);
const round2 = note([
  ["Who is Tom, the one from the loan company?", "Tom founded Lendly. He's a client of Priya's."],
  ["Anything else?", ""],
]);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "answers-"));

test("accumulates rounds and doesn't count the same version twice", () => {
  const dir = tmp();
  const v1 = { origin: "a.md", date: "2026-03-01T00:00:00Z", body: round1 };
  const v2 = { origin: "b.md", date: "2026-03-04T00:00:00Z", body: round2 };

  assert.equal(harvest(KEY, [v1], { dir }).added, 1);
  const { log, added } = harvest(KEY, [v2, v1], { dir });
  assert.equal(added, 1);
  assert.equal(log.rounds.length, 2);
  assert.equal(askedRounds(log), 2);

  const text = renderLog(log);
  assert.match(text, /Zentrix/);
  assert.match(text, /Lendly/);
});

test("correction rounds are part of the log but don't count as asked rounds", () => {
  const dir = tmp();
  harvest(KEY, [{ origin: "a.md", date: "1", body: round1 }], { dir });
  const pairs = [{ question: "Correction from the person note [[Sam Ortiz]]", answer: "Sam is the CTO, not the CEO." }];
  assert.equal(addCorrection(KEY, { origin: "person:Sam Ortiz", pairs }, { dir }), true);
  assert.equal(addCorrection(KEY, { origin: "person:Sam Ortiz", pairs }, { dir }), false, "same correction twice is one round");

  const { log } = harvest(KEY, [], { dir });
  assert.equal(log.rounds.length, 2);
  assert.equal(askedRounds(log), 1);
  assert.match(renderLog(log), /not the CEO/);
});

test("recognizes a question already answered even when worded differently", () => {
  const dir = tmp();
  const { log } = harvest(KEY, [
    { origin: "a.md", date: "1", body: round1 },
    { origin: "b.md", date: "2", body: round2 },
  ], { dir });

  assert.ok(alreadyAnswered("Who is Gabe, the friend who wanted to invest?", log));
  assert.ok(alreadyAnswered("What is Centrics and who is behind it?", log));
  assert.ok(alreadyAnswered("Is Tom from Lendly a client of ours?", log));
  assert.equal(alreadyAnswered("How much does the agency charge each client per month?", log), null);
});

test("a log follows a renamed person note", () => {
  const dir = tmp();
  harvest("person:Dana", [{ origin: "a.md", date: "1", body: round1 }], { dir });
  assert.equal(moveLog("person:Dana", "person:Dana Reyes", { dir }), true);
  assert.equal(harvest("person:Dana Reyes", [], { dir }).log.rounds.length, 1);
  assert.equal(harvest("person:Dana", [], { dir }).log.rounds.length, 0);
});
