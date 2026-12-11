/**
 * The open-questions block: the contract between this pipeline and whoever
 * answers the questions (a person editing the note, or Grokbot).
 *
 * Meeting notes and person notes use exactly the same block:
 *
 *   ## Open questions
 *
 *   <!-- questions -->
 *   Answer under each question, on the line that starts with `>`.
 *
 *   **1. Who is Speaker 2, the one who said they're leaving Acme?**
 *
 *   >
 *
 *   <!-- /questions -->
 *
 * An answer goes on the `>` line under its question (more `>` lines are fine).
 * A question whose `>` lines are all empty is unanswered. That is the whole
 * protocol: the note's `note_status` can also be set to `answered`, but a note
 * whose questions all have answers counts as answered anyway.
 */

export const QUESTIONS_HEADING = "## Open questions";
export const QUESTIONS_START = "<!-- questions -->";
export const QUESTIONS_END = "<!-- /questions -->";

/** The states a note with questions goes through (`note_status:`). */
export const NOTE_STATUS = Object.freeze({
  pending: "pending-answer",
  answered: "answered",
  complete: "complete",
});

const BLOCK_RE = /<!-- questions -->([\s\S]*?)<!-- \/questions -->/;
const QUESTION_RE = /^\*\*(\d+)\.\s*(.*)\*\*\s*$/;

/** The questions block, ready to append to a note. Empty string if there are none. */
export function renderQuestionsBlock(questions) {
  if (!questions.length) return "";
  return [
    QUESTIONS_HEADING,
    "",
    QUESTIONS_START,
    "Answer under each question, on the line that starts with `>`.",
    "",
    ...questions.flatMap((q, i) => [`**${i + 1}. ${q}**`, "", ">", ""]),
    QUESTIONS_END,
  ].join("\n");
}

/**
 * Every question in the note's block, with its number, its answer (the `>`
 * lines joined, possibly empty) and whether it had a `>` line at all.
 */
export function parseQuestions(text) {
  const block = String(text).match(BLOCK_RE);
  if (!block) return [];

  const out = [];
  let current = null;
  for (const line of block[1].split(/\r?\n/)) {
    const q = line.match(QUESTION_RE);
    if (q) {
      current = { number: Number(q[1]), text: q[2].trim(), answerLines: [], hasQuote: false };
      out.push(current);
      continue;
    }
    if (!current || !/^>/.test(line)) continue;
    current.hasQuote = true;
    const answer = line.replace(/^>\s?/, "").trim();
    if (answer) current.answerLines.push(answer);
  }
  return out.map(({ number, text, answerLines, hasQuote }) => ({
    number, text, hasQuote, answer: answerLines.join(" ").trim(),
  }));
}

/** The questions that still have no answer, with the number they have in the note. */
export function unansweredQuestions(text) {
  return parseQuestions(text)
    .filter((q) => q.hasQuote && !q.answer)
    .map(({ number, text: t }) => ({ number, text: t }));
}

/** The answered questions, as `{ question, answer }` pairs. */
export function extractAnswers(text) {
  return parseQuestions(text)
    .filter((q) => q.answer)
    .map((q) => ({ question: q.text, answer: q.answer }));
}

/**
 * True if the note has at least one question and none is unanswered. A
 * half-answered note does not count: redoing it would spend a summary and lose
 * the chance to use the answers still missing.
 */
export function allAnswered(text) {
  const qs = parseQuestions(text);
  return qs.length > 0 && qs.every((q) => !q.hasQuote || q.answer);
}

/**
 * Whether a note is ready to be redone with its answers: marked `answered`,
 * or still `pending-answer` but with every question answered (the answering
 * side does not always flip the status, and the note would be stuck forever).
 */
export function isAnswered(fm, body) {
  const status = String(fm.note_status ?? "").trim();
  return status === NOTE_STATUS.answered || (status === NOTE_STATUS.pending && allAnswered(body));
}

/** The note body without its questions block (and the heading above it). */
export function removeQuestionsBlock(body) {
  return String(body)
    .replace(/\n*(?:---\s*\n+)?## Open questions\s*\n+<!-- questions -->[\s\S]*?<!-- \/questions -->\n?/, "\n")
    .replace(/\n{3,}/g, "\n\n");
}
