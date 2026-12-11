/**
 * Transcript utilities shared by the sources.
 *
 * Every source returns a Transcript object:
 *
 *   {
 *     text,          // EXACTLY what gets passed to the model
 *     segments,      // [{ seconds|null, speaker, text }]
 *     speakers,      // raw names, in order of appearance
 *     anonymous,     // unrecognized speakers ("Speaker 2"), kept out of `speakers`
 *     durationMin,
 *     ready,         // false ⇒ the source is still processing it
 *   }
 *
 * `text` is source data and is not normalized: the prompt is written against
 * Fathom's format, and rewriting it would lose the timestamp deep links.
 * Sources that don't have that format build their `segments` and produce the
 * text with `renderTranscript`.
 */

/** A speaker that isn't a person: Wispr emits this when it doesn't recognize the voice. */
const ANONYMOUS = /^speaker\s*\d+$/i;

export function isAnonymousSpeaker(name) {
  return ANONYMOUS.test(String(name).trim());
}

/**
 * Builds the text the model sees from segments.
 *
 * With timestamps it emits Fathom's format (`[MM:SS] Name: text`); without
 * timestamps, `Name: text`. Either way it is one line per turn, which is what
 * the prompt expects to read.
 */
export function renderTranscript(segments) {
  return segments
    .map(({ seconds, speaker, text }) =>
      seconds == null ? `${speaker}: ${text}` : `[${formatTime(seconds)}] ${speaker}: ${text}`,
    )
    .join("\n");
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const twoDigits = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${twoDigits(m)}:${twoDigits(s)}` : `${m}:${twoDigits(s)}`;
}

/**
 * Derives the metadata the sources don't expose through their API: unique
 * speakers and, if there are timestamps, duration.
 *
 * Anonymous speakers are left out. They aren't people, so sending them to the
 * model only invites it to guess who "Speaker 3" is in a conversation where
 * several people are named — and a wrong person note in the CRM costs far
 * more than a missing participant.
 */
export function deriveMeta(segments) {
  const speakers = [];
  const anonymous = new Set();
  let lastSeconds = 0;

  for (const { seconds, speaker } of segments) {
    if (isAnonymousSpeaker(speaker)) anonymous.add(speaker);
    else if (!speakers.includes(speaker)) speakers.push(speaker);

    if (seconds != null && seconds > lastSeconds) lastSeconds = seconds;
  }

  return {
    speakers,
    anonymous: [...anonymous],
    // Round up: a 4:26 meeting is "5 min", not "4".
    durationMin: lastSeconds ? Math.max(1, Math.ceil(lastSeconds / 60)) : null,
  };
}

/** Duration in minutes between two ISO instants, rounded up. */
export function durationFromRange(start, end) {
  if (!start || !end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.max(1, Math.ceil(ms / 60_000));
}

/**
 * Calendar date (YYYY-MM-DD) of an instant, in the given time zone.
 *
 * Don't use `toISOString().slice(0, 10)`: in UTC, a 9 PM meeting in New York
 * lands on the next day, the note goes to the wrong day and the file gets the
 * wrong name.
 */
export function localDate(instant, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant instanceof Date ? instant : new Date(instant));
}
