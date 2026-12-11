# meeting-notes-obsidian

Turns your recorded meetings into notes in your Obsidian vault, and keeps a
note per person you meet with.

Every 15 minutes, on your Mac:

1. It picks up new recordings from **Fathom** and/or **Wispr Flow**.
2. It asks **Claude** (through your Claude Code login, no API key) for a
   structured summary and writes it as a meeting note, linked to the people
   who were there and the people who were talked about.
3. When someone new speaks, it creates a **person note** for them.
4. Anything it isn't sure about becomes an **open question** at the end of the
   note, and it notifies **Grokbot** (or any webhook you point it at), which
   asks you and writes your answers back into the note.
5. Next run, the note is **rewritten with your answers**. If an answer about a
   person shows that a meeting note got something wrong, that meeting note is
   rewritten too.

macOS only (it runs as a launchd agent).

## What you get in the vault

```
Meetings/2026/2026-03-04 - Northwind pilot kickoff (123456).md
People/Dana Reyes.md
System/Proper names.md
System/Archive/            ← old versions of rewritten notes; nothing is deleted
People.base, Meetings.base ← Obsidian Bases tables
```

A meeting note:

```markdown
---
type: meeting
date: 2026-03-04
duration_min: 32
participants: ["Alex Smith", "Dana Reyes"]
people: ["[[Dana Reyes]]"]
mentioned: ["[[Sam Ortiz]]"]
summary: "Pilot scope, budget and the contract timeline with Northwind"
topics: [northwind-pilot, pricing, contracts]
source: fathom
recording_id: "123456"
…
---
# Northwind pilot kickoff

## Summary
## Topics
### 1. …
## Key decisions
## Next steps
## Ideas mentioned
```

A person note has its facts in the frontmatter (`role`, `company`,
`relationship`, `met_through`, `last_contact`, `meeting_count`,
`shared_topics`…), a short description, sections like **Pending** and **Next
step**, and a table of every meeting with them, kept up to date automatically.

`System/How this vault is maintained.md` (copied in step 4 below) explains to
you, inside Obsidian, what the pipeline writes and what is yours.

## Install

### 1. Requirements

- **macOS** and **Node.js 22 or newer** (`node --version`).
- **Obsidian**, with a vault. Bases (the `.base` tables) need Obsidian 1.9+.
- **Claude Code**, installed and logged in: `claude --version` should work in
  a terminal. The pipeline runs `claude -p` with your login; there's no API
  key to set up. Each summary is one `claude -p` call, so it counts against
  your plan's usage.
- **Fathom** and/or **Wispr Flow** accounts.

```bash
git clone <this repo> meeting-notes-obsidian
cd meeting-notes-obsidian
```

There are no dependencies to install. (The MCP connectors run through
`npx mcp-remote`, pinned to a fixed version, which npx downloads the first
time.)

**Then run the guided setup:**

```bash
npm run setup
```

It asks for your vault (from the ones Obsidian knows), your name and how you
appear in transcripts, your timezone, the notes' language and which sources
you use, and writes `config.json`. Then it copies the starter files into the
vault (never overwriting one you have), opens the browser to connect Fathom
and Wispr Flow, saves the webhook if you have one, does a dry run and starts
the schedule. Run it again any time to change your answers.

Steps 2 to 7 below are what it does, for doing them by hand or redoing one.

### 2. Connect Fathom

```bash
./bin/probe-mcp.mjs --url https://api.fathom.ai/mcp
```

A browser opens to authorize Fathom. When it's done, the probe lists Fathom's
tools. The token is cached in `~/.mcp-auth/` and renewed on its own, so
scheduled runs never need a browser.

### 3. Connect Wispr Flow

Wispr Flow needs **Cloud Sync turned on**, and you must sign in to Wispr with
**Google, Apple or Microsoft** — with email and password the connector does not
authorize.

```bash
./bin/probe-mcp.mjs --url https://api.wisprflow.ai/connect/mcp
```

Use only one of the two? Set `"enabled": false` for the other in step 5.

### 4. Set up the vault

Copy the contents of `vault-template/` into your vault:

```bash
cp -Rn vault-template/ "/path/to/your vault/"
```

(`-n` never overwrites a file you already have.) It adds the two Bases
tables, an empty `System/Proper names.md`, a person template and the
explainer note. If you use other folder names than `Meetings`, `People` and
`System`, change them in `config.json` (`folders`) and in the `file.inFolder`
filter of each `.base` file.

### 5. Configure

```bash
cp config.example.json config.json
```

| Key | What it is |
|---|---|
| `vaultPath` | Absolute path to your vault. |
| `ownerName` | Your name as it should appear in the notes. |
| `aliases` | **Every way you show up as a speaker in transcripts**: your full name, your first name, how your account is named. See below. |
| `timezone` | Decides which day a meeting belongs to. Defaults to your Mac's. |
| `language` | Language the notes are written in (headings stay in English). |
| `model` | Claude model for summaries. |
| `sources.<name>.enabled` | Turn Fathom or Wispr off. |
| `sources.<name>.aliases` | Extra names you appear as in that source only (Fathom often uses your workspace or company name). |
| `personQuestions` | Which questions new person notes get. See [Person notes](#person-notes). |
| `folders` | Vault layout, if yours differs from the defaults. |
| `claudePath` | Only if `claude` isn't found on its own. |

**Why `aliases` matters:** transcripts name you however your account or the
speech recognition does. A name not in the list looks like a stranger, so you
would be linked as a participant of your own meetings, or get a person note
about yourself. If that happens, add the name and rerun.

Then the webhook, if you use Grokbot:

```bash
cp .env.example .env    # fill in GROKBOT_WEBHOOK_URL and GROKBOT_WEBHOOK_AUTH
```

Without `.env` everything still works: the questions stay in the notes for you
to answer by hand.

### 6. Try it

```bash
npm run dry-run
```

It checks the config, asks each source what's new and lists what it would
process, without downloading transcripts, calling Claude or writing anything.
The first run of each source starts from "now"; to bring in past meetings:

```bash
./bin/process-meetings.mjs --since 2026-03-01T00:00:00Z --limit 2
```

`--limit` caps how many meetings get summarized in one go (default 5).

### 7. Run it on a schedule

```bash
npm run install-agent      # every 15 minutes, and once now
npm run uninstall-agent    # stop it
```

It installs a launchd agent (`com.meeting-notes.agent`) for your user, with
the paths of this folder, `node` and `claude` filled in. Logs go to `logs/`.

## The question loop

Questions are always the same block, at the end of a meeting or person note:

```markdown
## Open questions

<!-- questions -->
Answer under each question, on the line that starts with `>`.

**1. Who is Speaker 2, the one who said they're leaving Acme at the end of the month?**

> That's Dana Reyes, she runs finance at Northwind.

<!-- /questions -->
```

- Answer on the `>` line under each question. Several `>` lines are fine.
- The note has `note_status: pending-answer`. Once **every** question has an
  answer, the next run picks it up. You (or Grokbot) can also set
  `note_status: answered` to have it picked up with some questions left blank.
- The rewritten note ends as `note_status: complete`. A note gets at most two
  rounds of questions; after that it's closed with whatever is known.
- Answers are **authoritative**: if you say Speaker 2 is Dana, the note is
  rewritten with Dana; if you say "it's Zentrix, not Centrics", the corrected
  spelling is used everywhere and added to `System/Proper names.md`, so the
  next meeting already gets it right.

When nobody knows who spoke (Wispr's `Speaker 2`, or someone joining with a
company account), the first note is deliberately brief, without attributing
anything to anyone, and asks who they were.

## Person notes

When someone new speaks in a meeting, the pipeline creates their note with
what it could infer, `review: true`, and questions for whatever is still
empty. A question whose field the meeting already answered isn't asked.

| Question | Goes to | Default |
|---|---|---|
| What's their role? | `role` | on |
| What company or companies? | `company` | on |
| Where are they based? | `location` | on |
| Full name, and other spellings? | `aliases` (how they're recognized in future meetings) | on |
| How did you meet, and who introduced you? | `met_through` | on |
| What's your relationship? | `relationship` (free text) | on |
| Where do you usually talk? | `channel` | on |
| What projects do you share? | `projects` | on |
| Anything pending between you? | **Pending** section | on |
| What's the next step? | **Next step** section | on |
| Is anything in this note wrong? | — | on |
| Money or agreements involved? | **Money & agreements** section | off |
| What have they brought you? | **What they bring** section | off |
| What to remember before talking to them? | **Before you talk** section | off |
| Anything sensitive? | **Sensitive** section | off |
| Email, LinkedIn, website? | `email`, `links` | off |

Turn each one on or off in `personQuestions`. Turning off a section's
question also leaves that section out of new notes. `since` and
`last_contact` are filled in from the meeting date, never asked.

When the questions are answered, Claude **rewrites** the note: answers win
over what was inferred, and anything they don't contradict stays. A copy of
the previous version goes to `System/Archive/` first. Then:

- If an answer gives the person's real name, the note is **renamed** and every
  link to it in the vault is updated; the old name stays as an alias.
- If an answer shows a **meeting note is wrong** ("that wasn't Rob, it was
  Sam"), that meeting is rewritten from its transcript with the correction,
  in the same run (the transcript is fetched again from the source).
- When nothing is left to ask, the note becomes `review: false`.

Things the pipeline keeps up to date in every person note, on every run: the
**Meetings** and **Mentioned in** tables (between `<!-- crm:… -->` markers),
`meeting_count`, `shared_topics`, and `last_contact` (only ever moved
forward, so a date you set by hand is kept). Everything else is yours.

## Grokbot

Grokbot is the agent that takes the open questions to you (by chat, for
example) and writes your answers back into the note. Any webhook receiver
that can do the same works: [docs/question-agent.md](docs/question-agent.md)
has ready-to-paste instructions for such an agent.

When a note is left with open questions, the pipeline POSTs JSON to
`GROKBOT_WEBHOOK_URL`, with `GROKBOT_WEBHOOK_AUTH` as the `Authorization`
header. The same note with the same open questions is sent only once.

A meeting note:

```json
{
  "event": "meeting_questions",
  "title": "Northwind pilot kickoff",
  "date": "2026-03-04",
  "file": "Meetings/2026/2026-03-04 - Northwind pilot kickoff (123456).md",
  "questions": [
    { "number": 1, "text": "Who is Speaker 2, the one who said they're leaving Acme?" }
  ]
}
```

A new (or rewritten) person note:

```json
{
  "event": "person_review",
  "name": "Dana Reyes",
  "file": "People/Dana Reyes.md",
  "created_from": "Meetings/2026/2026-03-04 - Northwind pilot kickoff (123456).md",
  "date": "2026-03-04",
  "role": "CFO",
  "company": "Northwind",
  "description": "Runs finance at Northwind. Asked about payment terms.",
  "questions": [
    { "number": 1, "text": "Where is Dana Reyes based?" },
    { "number": 2, "text": "Is anything in this note wrong?" }
  ]
}
```

`file` is relative to the vault. What the receiver has to do:

1. Ask the questions. `number` is the question's number in the note.
2. Write each answer **on the `>` line right under its question**, in the
   note at `file`. Leave everything else in the note as it is.
3. Optionally set `note_status: answered` in the frontmatter. Not needed if
   every question has an answer.

To send notifications by hand (for notes from before the webhook was set up,
or to test it):

```bash
./bin/grokbot-notify.mjs --dry-run         # show what would be sent
./bin/grokbot-notify.mjs                   # send it
./bin/grokbot-notify.mjs "People/Dana Reyes.md"
```

## Commands

```bash
npm run setup                               # guided setup; rerun to change answers
npm start                                   # one run, same as the scheduled one
npm run dry-run                             # what would be processed; writes nothing
./bin/process-meetings.mjs --since <ISO>    # bring in history
./bin/process-meetings.mjs --limit 1        # summarize at most one meeting
./bin/process-meetings.mjs --force --since <ISO>   # redo notes already written
./bin/process-meetings.mjs --recover fathom:123456 # retry a meeting that was abandoned
npm run sync                                # rebuild the person-note tables
npm test
```

`MEETING_NOTES_SOURCES=fathom npm start` uses only the sources listed, without
touching the config: handy when one of them is broken.

## How it works

| Phase | What it does | Model? |
|---|---|---|
| People | Rewrites person notes whose questions were answered; queues meeting notes the answers prove wrong. | yes |
| Redo | Redoes meeting notes whose questions were answered, and the queued ones, with every answer as authoritative input. | yes |
| Collect | Lists new meetings per source and downloads the transcripts. | no |
| Dedup | Drops the second recording of a meeting recorded with both tools. | no |
| Summarize | Writes the note, creates person notes, sends open questions. | yes |
| Sync | Rebuilds each person note's meetings table and counters from the meeting notes. | no |

- **Context.** Before summarizing, the people named in the transcript are
  looked up in the vault and their notes go into the prompt, so the summary
  understands who's who instead of paraphrasing.
- **Who was there.** Speakers are matched against person-note names and
  `aliases` in code first; the model only decides the ones left over, and its
  answer is checked: a link to a note that doesn't exist is dropped. When two
  people share a first name and the transcript says only that, nothing is
  linked rather than guessing.
- **Duplicates.** If Fathom and Wispr both record a call, they're matched by
  date, duration, speakers and, above all, rare words in the content (names,
  products, numbers). Above 0.80 only one note is written; in the doubtful
  band both are written and the log says so. An extra note takes ten seconds
  to delete; a missing one goes unnoticed.
- **Retries.** A transcript that isn't ready is retried for 24 h after the
  meeting ended. A failure on our side (Claude, parsing, the connector) is
  retried with backoff for 7 days. Then it's abandoned with an ERROR in the
  log, and `--recover <key>` brings it back.
- **State** lives in `state/` (processed meetings, the answers log, saved
  transcripts of notes waiting for answers) and is gitignored. Saved
  transcripts are deleted once their note is complete.
- **Nothing is deleted.** Rewritten notes that change file name, and every
  person note before a rewrite, go to `System/Archive/`.

`docs/wispr-mcp.md` documents the Wispr Flow connector, which Wispr doesn't
publish; the parser is written against it.

## Troubleshooting

**No new notes.** Look at `logs/<date>.log`. `transcript-not-ready` means the
source is still processing; it resolves on its own.

**A source shows as not available.** The log says `no cached OAuth token`.
Authorize again in a terminal with `./bin/probe-mcp.mjs --url <the source's
URL>`. The pipeline never starts the OAuth flow itself: under launchd there's
no browser.

**The agent doesn't run.** `launchctl print gui/$(id -u)/com.meeting-notes.agent`
shows the last exit code; `logs/launchd.err.log` has startup errors (usually
`node` or `claude` not found — reinstall with `npm run install-agent` after
fixing your PATH, or set `claudePath`).

**Claude fails under launchd but works in a terminal.** Claude Code finds its
login in the Keychain by your user name; the agent sets `USER` and `LOGNAME`
for that. Check `npm run install-agent -- --print` shows your user, and that
`claude -p "hi"` works in a plain terminal.

**You're linked to your own meetings, or got a person note about yourself.**
Add that spelling to `aliases` in `config.json` (or `sources.<name>.aliases`).
Delete the stray person note by moving it to the archive.

**Someone's name keeps coming out wrong.** Add it to the person's `aliases`
(so they're matched without asking the model) or to `System/Proper names.md`
(so the spelling is fixed in every note).

**A person is linked to the wrong meeting.** Fix `people:` or `mentioned:` in
the meeting note's frontmatter and run `npm run sync`. Never edit the table in
the person note: it's regenerated.

**Two notes for one meeting.** Dedup wasn't sure and wrote both; delete the
extra one. **A meeting marked as duplicate that wasn't:** delete its entry in
`processed` in `state/state.json` and rerun with `--since` covering that date.

**Start over.** Delete `state/state.json` and run with `--since`. Existing
notes are rewritten; the old version is archived when the title changes.

## License

MIT. See [LICENSE](LICENSE).
