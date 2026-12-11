/**
 * The follow-up questions a person note can get, and where each answer goes.
 *
 * Which ones are on comes from `personQuestions` in config.json. A question is
 * asked only while its field or section is still empty: if the model already
 * inferred someone's role from the meeting, nobody gets asked for it.
 *
 * The answers are not copied into fields by code. They go to Claude together
 * with the note, and Claude rewrites the note (see the person-review phase in
 * bin/process-meetings.mjs and prompts/person.md). That way an answer like
 * "that wasn't Rob, it was Sam" can change what the note says, not just fill a
 * blank.
 */

import { config } from "./config.mjs";
import { asList } from "./vault.mjs";

/**
 * `field`: a frontmatter key. `section`: a `## Heading` in the body.
 * `always`: asked even when there is nothing obviously missing.
 */
export const PERSON_QUESTIONS = [
  { id: "role", field: "role", text: (n) => `What's ${n}'s role?` },
  { id: "company", field: "company", text: (n) => `What company or companies is ${n} with?` },
  { id: "location", field: "location", text: (n) => `Where is ${n} based?` },
  {
    id: "aliases",
    field: "aliases",
    text: (n) => `What's ${n}'s full name, and are there other ways it gets spelled or said?`,
  },
  { id: "met_through", field: "met_through", text: (n) => `How did you meet ${n}, and who introduced you?` },
  { id: "relationship", field: "relationship", text: (n) => `What's your relationship with ${n}?` },
  {
    id: "channel",
    field: "channel",
    text: (n) => `Where do you usually talk with ${n} (email, WhatsApp, Slack, calls…)?`,
  },
  { id: "projects", field: "projects", text: (n) => `What projects do you share with ${n}?` },
  { id: "pending", section: "Pending", text: (n) => `Is anything pending between you and ${n}?` },
  { id: "next_step", section: "Next step", text: (n) => `What's the next step with ${n}?` },
  { id: "corrections", always: true, text: () => "Is anything in this note wrong?" },
  { id: "money", section: "Money & agreements", text: (n) => `Is any money or agreement involved with ${n}?` },
  { id: "brings", section: "What they bring", text: (n) => `What has ${n} brought you?` },
  {
    id: "before_you_talk",
    section: "Before you talk",
    text: (n) => `What should you remember before talking to ${n}?`,
  },
  {
    id: "sensitive",
    section: "Sensitive",
    text: (n) => `Is there anything sensitive about ${n} to keep in mind? (It stays in your vault.)`,
  },
  { id: "contact", fields: ["email", "links"], text: (n) => `What's ${n}'s email, LinkedIn or website?` },
];

/** The optional body sections of a person note, in the order they are written. */
export const PERSON_SECTIONS = PERSON_QUESTIONS.filter((q) => q.section).map((q) => ({
  id: q.id,
  title: q.section,
}));

const enabled = (id, toggles = config.personQuestions ?? {}) => toggles[id] === true;

/** The sections a new person note can have: those whose question is on. */
export function enabledSections(toggles) {
  return PERSON_SECTIONS.filter((s) => enabled(s.id, toggles));
}

function isEmpty(v) {
  if (Array.isArray(v)) return v.length === 0;
  return v === undefined || v === null || String(v).trim() === "";
}

/** The text of a `## title` section, without the heading. Empty if absent. */
export function sectionText(body, title) {
  const lines = String(body).split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${title}`);
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l) || l.trim() === "---");
  return (end < 0 ? rest : rest.slice(0, end))
    .filter((l) => !/^>\s*\[!/.test(l) && !/^<!--/.test(l))
    .join("\n")
    .trim();
}

/**
 * The questions to ask about a person note: the enabled ones whose field or
 * section is still empty. `name` is how the person is called in the question.
 */
export function questionsFor({ name, fm, body }, toggles) {
  return PERSON_QUESTIONS.filter((q) => enabled(q.id, toggles))
    .filter((q) => {
      if (q.always) return true;
      if (q.field) return isEmpty(q.field === "aliases" ? asList(fm.aliases) : fm[q.field]);
      if (q.fields) return q.fields.every((f) => isEmpty(fm[f]));
      return !sectionText(body, q.section);
    })
    .map((q) => q.text(name));
}
