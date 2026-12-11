/**
 * The open-questions block shared by meeting and person notes.
 * Run with: npm test
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allAnswered, extractAnswers, isAnswered, removeQuestionsBlock, renderQuestionsBlock, unansweredQuestions,
} from "../lib/questions.mjs";

const block = renderQuestionsBlock(["Who is Speaker 2?", "What's the budget?", "When is the launch?"]);
const answer = (text, n, value) => {
  let i = 0;
  return text.replace(/^>$/gm, (l) => (++i === n ? `> ${value}` : l));
};

test("renders one empty `>` line per question", () => {
  assert.match(block, /^## Open questions\n\n<!-- questions -->/);
  assert.equal(block.match(/^>$/gm).length, 3);
  assert.match(block, /<!-- \/questions -->$/);
  assert.equal(renderQuestionsBlock([]), "");
});

test("unanswered questions keep their number", () => {
  const half = answer(block, 2, "About 20k.");
  assert.deepEqual(unansweredQuestions(half).map((q) => q.number), [1, 3]);
  assert.deepEqual(extractAnswers(half), [{ question: "What's the budget?", answer: "About 20k." }]);
  assert.equal(allAnswered(half), false);
});

test("multi-line answers are joined", () => {
  const text = block.replace("**1. Who is Speaker 2?**\n\n>", "**1. Who is Speaker 2?**\n\n> Dana Reyes.\n> She runs ops.");
  assert.equal(extractAnswers(text)[0].answer, "Dana Reyes. She runs ops.");
});

test("a note counts as answered when flagged, or when every question has an answer", () => {
  const all = answer(answer(answer(block, 1, "a"), 1, "b"), 1, "c");
  assert.equal(allAnswered(all), true);
  assert.equal(isAnswered({ note_status: "pending-answer" }, all), true);
  assert.equal(isAnswered({ note_status: "pending-answer" }, block), false);
  assert.equal(isAnswered({ note_status: "answered" }, answer(block, 1, "a")), true);
  assert.equal(isAnswered({}, all), false, "a note without note_status is a normal note");
  assert.equal(isAnswered({ note_status: "complete" }, all), false);
});

test("removes the block and the separator above it", () => {
  const note = `# Title\n\nBody.\n\n---\n\n${block}\n`;
  assert.equal(removeQuestionsBlock(note).trim(), "# Title\n\nBody.");
});
