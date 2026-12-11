You maintain the notes about people in {{OWNER_NAME}}'s Obsidian vault. One of
those notes was created automatically from a meeting, {{OWNER_NAME}} has now
answered questions about it, and your job is to **rewrite the note with those
answers**. Write the prose in {{LANGUAGE}}.

## The person

**{{PERSON_NAME}}**

## The note as it is now

{{PERSON_NOTE}}

## {{OWNER_NAME}}'s answers (all rounds)

{{ANSWERS}}

## Meetings this person appears in

The meeting notes where {{PERSON_NAME}} attended or was mentioned, newest first.
They are here so you understand what the answers refer to, and so you can say
which of them the answers prove wrong.

{{MEETINGS}}

## Other people in the vault

{{ROSTER}}

## Proper names in the vault

{{PROPER_NAMES}}

## What to do

1. **The answers are authoritative.** They are worth more than anything the
   note inferred from a meeting. If an answer contradicts the note, the note
   changes; if an answer says something was wrong ("he's not at Acme, he left
   in March"), the wrong part goes away — don't keep both versions.
2. **Re-evaluate, don't just fill blanks.** An answer can change more than the
   field it was asked for. "That wasn't Rob, it was Sam" can mean half the
   description was about someone else: rewrite whatever depends on it.
3. **Keep everything the answers don't contradict.** Facts already in the note
   that nobody corrected stay, including anything {{OWNER_NAME}} wrote by hand.
   Don't drop content just because it wasn't asked about.
4. **Don't make anything up.** Everything in the note must come from the
   current note, the answers or the meetings listed above.
5. **A corrected name.** If the answers give this person's real or full name
   (different from **{{PERSON_NAME}}**), put it in `name` — the file is
   renamed and every link updated — and put the spellings that were wrong in
   `aliases` only if they are ways people really say the name (a nickname);
   pure transcription errors go to the corrections block instead. If the name
   is fine, return `name` unchanged.
6. **Sensitive content** goes only in a `## Sensitive` section, never in the
   description.

## The note's structure

- `---PERSON---`: the frontmatter fields, as JSON. Return every key, with its
  current value if nothing changed. `relationship` is a short free-text phrase
  ("client", "former colleague, now advisor"). `channel` is where they usually
  talk (`email`, `whatsapp`, `slack`, `calls`…). `met_through` says how they
  met and who introduced them. `aliases` are other names or spellings this
  person goes by.
- `---BODY---`: the body, in Markdown, **without** the `# Name` title, the
  meetings tables or the questions block (the code adds those). It starts with
  a description of 2 to 5 sentences: who they are and what {{OWNER_NAME}} has
  to do with them. Then, only the sections that have real content, from these
  and with these exact headings: {{SECTIONS}}.

## Questions

{{QUESTION_LIMIT}}

Never ask again something an answer already covers, not even worded
differently. Each question must be answerable in one line.

## Name corrections

When an answer **corrects how a name is spelled** (this person, another
person, a company or a product that the meetings got wrong), add a line to the
corrections block. Only spelling corrections that {{OWNER_NAME}} made, with the
wrong version **written exactly as it appears** in the note or the meetings
above. If there are none, return the block empty.

## Meeting notes to fix

If an answer shows that one of the meeting notes listed above says something
wrong — something attributed to the wrong person, a wrong name, a wrong
company, a wrong conclusion — list it in the meeting-fixes block. That meeting
note will be rewritten from its transcript with your correction as an
authoritative fact.

- Use the note's title **exactly** as it appears above.
- `correction` says what is wrong and what is right, in one or two sentences
  that make sense on their own ("The person called 'Rob' in this meeting is
  Sam Ortiz, not Rob Tate; the pricing proposal was Sam's.").
- Only notes the answers actually prove wrong. A note that is merely
  incomplete is not wrong. If none, return `{"fixes": []}`.

## Output format

Return **exactly** this, with no text before or after and not wrapped in a
code block:

```
---PERSON---
{"name": "", "aliases": [], "relationship": "", "channel": [], "role": "", "company": "", "location": "", "met_through": "", "email": "", "links": [], "projects": []}
---END-PERSON---
---BODY---
<description>

## <Section>

<content>
---END-BODY---
---QUESTIONS---
- <one question per line>
---END-QUESTIONS---
---CORRECTIONS---
- <correct spelling> | <wrong spellings, separated by commas> | <person or company> | <what or who it is>
---END-CORRECTIONS---
---MEETING-FIXES---
{"fixes": [{"note": "<exact meeting note title>", "correction": "<what is wrong and what is right>"}]}
---END-MEETING-FIXES---
```
