/**
 * Detection of meetings recorded twice.
 *
 * With Fathom and Wispr both running on the same call, both record it and the
 * vault would end up with two notes of the same conversation.
 *
 * The problem is that the two sources share almost no metadata:
 *
 *   - Fathom doesn't expose the start time, only the date.
 *   - Wispr doesn't expose invitee emails (`attendees` comes back empty when
 *     recording without a bot, which is the normal case).
 *
 * So the match relies on what both do have: date, duration, speakers and —
 * above all — content. The content signal is the only one able to tell apart
 * two different meetings on the same day between the same people, which is
 * the typical case rather than the exception: it's common to have several
 * meetings in one day with the same colleague.
 *
 * The asymmetry of errors trumps everything else. A false positive is a
 * meeting that never got a note and nobody notices; a false negative is an
 * extra note that gets deleted by hand in ten seconds. That's why there is an
 * ambiguity band where, when in doubt, both are written.
 */

const DEDUP_THRESHOLD = 0.8; // from here on it counts as the same meeting
const AMBIGUOUS_THRESHOLD = 0.45; // between this and the above: warn and write both

/**
 * Stopwords. They add nothing to the content signature: any two meetings
 * share them and they only raise the background noise. Meetings can be in
 * Spanish or English, so the list covers both. Only words of 6+ characters
 * matter; shorter ones are filtered out anyway.
 */
const STOPWORDS = new Set([
  // Spanish
  "aunque", "cuando", "donde", "entonces", "porque", "también", "tambien",
  "siempre", "nunca", "después", "despues", "antes", "ahora", "bueno",
  "claro", "entonce", "digamos", "nosotros", "ustedes", "tenemos", "podemos",
  "quiero", "estaba", "estamos", "estaría", "estaria", "hacer", "haciendo",
  "decir", "diciendo", "parece", "parecía", "parecia", "mucho", "muchas",
  "muchos", "alguna", "algunas", "algunos", "alguno", "cualquier", "mismo",
  "misma", "todos", "todas", "poder", "puede", "pueden", "tiene", "tienen",
  "tenía", "tenia", "había", "habia", "hemos", "vamos", "vamo", "bastante",
  "primero", "segundo", "último", "ultimo", "manera", "forma", "cosas",
  "tema", "temas", "gente", "persona", "personas", "tiempo", "verdad",
  "igual", "obvio", "obviamente", "realmente", "literal", "literalmente",
  // English
  "because", "really", "actually", "probably", "something", "anything",
  "everything", "nothing", "someone", "anyone", "everyone", "somebody",
  "everybody", "people", "person", "thinking", "little", "already", "pretty",
  "should", "shouldn", "without", "through", "before", "around", "another",
  "different", "important", "basically", "literally", "obviously",
  "definitely", "totally", "exactly", "certainly", "honestly", "seriously",
  "generally", "usually", "always", "almost", "though", "although", "whether",
  "either", "rather", "instead", "better", "enough", "things", "talking",
  "saying", "getting", "making", "looking", "trying", "having", "wanted",
  "wouldn", "couldn", "anyway", "somewhere", "somehow", "sometimes",
  "together", "yourself", "myself", "itself", "ourselves", "themselves",
  "between", "during", "within", "question", "minute", "minutes", "second",
  "seconds", "moment", "perhaps", "certain", "whatever", "whenever",
  "wherever", "however", "therefore", "otherwise", "mentioned", "understand",
  "remember", "happened", "happening",
]);

/**
 * Set of rare terms in a transcript.
 *
 * Two different speech recognition systems on the same audio differ in
 * punctuation and filler words, but agree on infrequent terms: proper names,
 * products, numbers. That's where the signal is.
 *
 * Only words of 6 or more characters that appear at least twice count: a rare
 * word that appears only once is just as likely to be a transcription error.
 */
export function contentSignature(segments) {
  const frequency = new Map();

  for (const { text } of segments) {
    for (const word of normalizeText(text).split(/[^a-z0-9]+/)) {
      if (word.length < 6 || STOPWORDS.has(word)) continue;
      frequency.set(word, (frequency.get(word) ?? 0) + 1);
    }
  }

  const tokens = new Set();
  for (const [word, count] of frequency) {
    if (count >= 2) tokens.add(word);
  }
  return tokens;
}

function normalizeText(s) {
  return String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

/**
 * Overlap relative to the smaller set.
 *
 * Containment rather than Jaccard: if one source picks up fewer speakers than
 * the other — two people versus three, because one didn't recognize a voice —
 * Jaccard would give 0.66 even though containment is perfect and it's
 * obviously the same meeting.
 */
export function containment(a, b) {
  if (!a?.size || !b?.size) return 0;
  let common = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of smaller) if (larger.has(x)) common++;
  return common / smaller.size;
}

/** Distance in days between two YYYY-MM-DD calendar dates. */
function daysBetween(a, b) {
  const ms = Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
  return Math.round(ms / 86_400_000);
}

/**
 * Compares two candidates and returns a 0-to-1 score with the signals that
 * back it.
 *
 * A candidate is `{ key, source, date, durationMin, startedAt, endedAt,
 * speakers, emails, tokens }`.
 */
export function compare(a, b) {
  // Two recordings from the same source are two different meetings, not a
  // duplicate: each source already gives every recording its own id.
  if (a.source === b.source) return { score: 0, signals: [], tier: null };

  // ±1 day of tolerance because of the time zone trap: a 9 PM meeting in New
  // York can be recorded on the next day if one of the sources reported in
  // UTC.
  const days = daysBetween(a.date, b.date);
  if (days > 1) return { score: 0, signals: [], tier: null };

  const signals = [];

  // Tier 1: real temporal overlap. Only works when BOTH sources expose the
  // time; today Fathom doesn't, so in practice it never fires. It stays
  // implemented because it's the right signal the day it exists.
  if (a.startedAt && b.startedAt && a.endedAt && b.endedAt) {
    const start = Math.max(Date.parse(a.startedAt), Date.parse(b.startedAt));
    const end = Math.min(Date.parse(a.endedAt), Date.parse(b.endedAt));
    const overlap = (end - start) / 60_000;
    const shorter = Math.min(a.durationMin, b.durationMin);
    if (overlap > 0 && shorter > 0 && overlap / shorter >= 0.5) {
      return {
        score: 1,
        signals: [`temporal overlap ${Math.round(overlap)}min of ${shorter}min`],
        tier: "temporal",
      };
    }
    // If both have a time and they DON'T overlap, they are different
    // meetings. It's the only firm negative conclusion we can draw.
    return { score: 0, signals: ["no temporal overlap"], tier: null };
  }

  // Tier 2: heuristics. A compatible duration is a requirement, not a signal:
  // without it they aren't the same meeting no matter how much they talk
  // about the same thing.
  const durationDiff = Math.abs(a.durationMin - b.durationMin);
  const tolerance = Math.max(3, 0.25 * Math.min(a.durationMin, b.durationMin));
  if (durationDiff > tolerance) {
    return { score: 0, signals: [`incompatible duration ${a.durationMin}≠${b.durationMin}`], tier: null };
  }
  signals.push(`duration ${a.durationMin}≈${b.durationMin}`);
  if (days === 0) signals.push("same date");

  const speakers = containment(a.speakers, b.speakers);
  const content = containment(a.tokens, b.tokens);
  const emails = containment(a.emails, b.emails);

  signals.push(`speakers ${speakers.toFixed(2)}`, `content ${content.toFixed(2)}`);
  if (a.emails?.size && b.emails?.size) signals.push(`emails ${emails.toFixed(2)}`);

  // Content is the signal in charge: it's the only one that tells apart two
  // different meetings on the same day between the same people. Without it
  // there's no duplicate, no matter how much everything else matches.
  if (content < AMBIGUOUS_THRESHOLD) {
    return { score: content, signals, tier: null };
  }

  // Speakers confirm; so do emails, when they exist. Neither is enough on
  // its own.
  const support = (speakers >= 0.6 ? 1 : 0) + (emails > 0 ? 1 : 0);
  const score = Math.min(1, content + 0.15 * support);

  return { score, signals, tier: score >= DEDUP_THRESHOLD ? "content" : "ambiguous" };
}

/**
 * Finds the best duplicate of `cand` among `others`.
 *
 * If the top two scores are very close, it doesn't decide: two notes are
 * better than picking the wrong twin out of two similar meetings.
 */
export function findDuplicate(cand, others) {
  const scores = others
    .map((other) => ({ other, ...compare(cand, other) }))
    .filter((r) => r.score > 0)
    .sort((x, y) => y.score - x.score);

  if (!scores.length) return null;

  const [best, second] = scores;
  if (second && best.score - second.score < 0.1) {
    return {
      ...best,
      ambiguous: true,
      reason: `two candidates almost tied (${best.score.toFixed(2)} vs ${second.score.toFixed(2)})`,
    };
  }

  if (best.score < DEDUP_THRESHOLD) {
    return { ...best, ambiguous: true, reason: `score ${best.score.toFixed(2)} below the ${DEDUP_THRESHOLD} threshold` };
  }

  return { ...best, ambiguous: false };
}

export { DEDUP_THRESHOLD, AMBIGUOUS_THRESHOLD };
