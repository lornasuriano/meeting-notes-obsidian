---
type: system
---

# How this vault is maintained

Part of this vault is written by the meeting-notes pipeline, which runs on a
schedule on your Mac. This note says what it writes and what is yours.

## Meeting notes (`Meetings/<year>/`)

One note per recorded meeting, written by the pipeline. The frontmatter is
generated: `people:` (who attended) and `mentioned:` (who was talked about)
are what every person note's meetings table is built from, so if a link is
wrong, fix it there.

If the pipeline wasn't sure about something it leaves **open questions** at
the end of the note and sets `note_status: pending-answer`. Answer on the
line that starts with `>` under each question. On the next run the note is
rewritten from the transcript with your answers, and it ends up as
`note_status: complete`. A note can get at most two rounds of questions.

When a note is rewritten under a different title, the old version is moved to
`System/Archive/`. Nothing is ever deleted.

## Person notes (`People/`)

One note per person. The pipeline creates one when someone new speaks in a
meeting, marked `review: true` and with open questions about whatever it
couldn't tell from the meeting (role, how you met, what's pending…). Which
questions get asked is set in `personQuestions` in the pipeline's
`config.json`.

When you answer them, Claude rewrites the note with your answers, keeping
everything they don't contradict. If an answer changes the person's name, the
note is renamed and every link to it is updated. If an answer shows that a
meeting note got something wrong ("that wasn't Rob, it was Sam"), that
meeting note is rewritten too. A copy of the previous version goes to
`System/Archive/` first.

What the pipeline keeps updated in every person note, on every run:

- the blocks between `<!-- crm:meetings:… -->` and `<!-- crm:mentions:… -->`
  markers (the **Meetings** and **Mentioned in** tables) — don't edit inside
  them;
- `meeting_count` and `shared_topics`;
- `last_contact`, but only moving it forward: if you talked some other way,
  set it by hand and it will be kept.

Everything else is yours. You can create person notes by hand too (there's a
template in `System/Templates/Person.md`); the pipeline will start linking
meetings to them, matching by file name and `aliases`.

## Proper names (`System/Proper names.md`)

How names that speech recognition gets wrong are spelled. Add rows yourself
when you notice a name coming out wrong; the pipeline also adds one whenever
you correct a spelling in an answer.

## Views

`People.base` and `Meetings.base` are Obsidian Bases tables: everyone,
person notes waiting for review, people you haven't talked to in 90 days, and
meetings waiting on answers.
