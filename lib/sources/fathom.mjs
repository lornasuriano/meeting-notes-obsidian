/**
 * Source: Fathom.
 *
 * A bot joins the call and records it. The tools return text formatted for
 * reading, not JSON, so it is parsed with regexes. If the format ever
 * changes, `./bin/probe-mcp.mjs --url https://api.fathom.ai/mcp --tool
 * list_meetings` shows the raw text these parsers are written against — it
 * has already changed once, adding the invitees' emails at the end of the
 * listing line.
 */

import { McpClient, hasCachedAuth } from "../mcp-client.mjs";
import { deriveMeta, isAnonymousSpeaker } from "./transcript.mjs";

export const id = "fathom";
export const label = "Fathom";

const MCP_URL = "https://api.fathom.ai/mcp";

// A transcript with fewer segments than this is almost always a recording
// Fathom hasn't finished processing. Fathom doesn't expose a status flag, so
// the threshold is the only signal available.
const MIN_SEGMENTS = 12;

export function create({ config = {}, onLog = () => {} } = {}) {
  const url = config.mcpUrl ?? MCP_URL;
  const client = new McpClient({ url, label, pkg: config.mcpPackage, onLog });

  return {
    id,
    label,

    async isAvailable() {
      if (!hasCachedAuth(url)) {
        return {
          ok: false,
          reason: `no cached OAuth token; run ./bin/probe-mcp.mjs --url ${url} in a terminal`,
        };
      }
      return { ok: true };
    },

    async listMeetings(since, { maxPages = 3 } = {}) {
      const text = await client.callTool("list_meetings", {
        created_after: since,
        max_pages: maxPages,
      });
      return parseMeetingList(text);
    },

    async getTranscript(ref) {
      const text = await client.callTool("get_meeting_transcript", {
        recording_id: Number(ref.id),
        url: ref.url,
      });
      return parseTranscript(text);
    },

    /** The numeric recording_id already identifies the recording uniquely. */
    fileTag(ref) {
      return String(ref.id);
    },

    isReady(transcript) {
      return transcript.segments.length >= MIN_SEGMENTS;
    },

    notReadyReason(transcript) {
      return `transcript-not-ready (${transcript.segments.length} segments)`;
    },

    close: () => client.stop(),
  };
}

/**
 * Parses the text output of `list_meetings`.
 *
 * Observed format (one meeting per line):
 *   - <title> | <YYYY-MM-DD> | id: <int> | url: <url> | recorded by <name>[ | <email>…]
 *
 * The calendar invitees' emails come at the end, separated by the same bar.
 * They are captured separately from `recordedBy`: they are a strong signal
 * for detecting that two recordings are of the same meeting.
 */
export function parseMeetingList(text) {
  const pattern =
    /^-\s+(.*?)\s+\|\s+(\d{4}-\d{2}-\d{2})\s+\|\s+id:\s*(\d+)\s+\|\s+url:\s*(\S+)(?:\s+\|\s+recorded by\s+(.*))?$/;

  const meetings = [];
  for (const rawLine of text.split("\n")) {
    const match = rawLine.trim().match(pattern);
    if (!match) continue;

    // The "recorded by" tail may carry the name followed by the emails.
    const tail = (match[5] ?? "").split("|").map((s) => s.trim()).filter(Boolean);
    const recordedBy = tail.find((s) => !s.includes("@")) ?? null;
    const attendeeEmails = tail.filter((s) => s.includes("@")).map((s) => s.toLowerCase());

    meetings.push({
      source: id,
      id: String(match[3]),
      key: `${id}:${match[3]}`,
      title: match[1].trim(),
      date: match[2],
      startedAt: null, // Fathom doesn't expose the start time, only the date.
      url: match[4].trim(),
      recordedBy,
      attendeeEmails,
      externalRef: null,
    });
  }
  return meetings;
}

/** How many meetings Fathom said there were, to detect that the parser is out of date. */
export function parseMeetingCount(text) {
  const match = text.match(/Found\s+(\d+)\s+meeting/i);
  return match ? Number(match[1]) : null;
}

/**
 * Parses the transcript and extracts the metadata the meeting doesn't expose
 * through the API: participants (unique speakers) and duration (last
 * timestamp).
 *
 * Observed format per segment:
 *   [MM:SS](https://fathom.video/calls/123?timestamp=61) First Last: text
 */
export function parseTranscript(text) {
  const pattern = /^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]\([^)]*\)\s+([^:]+):\s*(.*)$/;

  const segments = [];
  for (const rawLine of text.split("\n")) {
    const match = rawLine.trim().match(pattern);
    if (!match) continue;

    // With hours present the format is [H:MM:SS]; otherwise [MM:SS].
    const seconds = match[3]
      ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
      : Number(match[1]) * 60 + Number(match[2]);

    segments.push({ seconds, speaker: match[4].trim(), text: match[5].trim() });
  }

  const { speakers, anonymous, durationMin } = deriveMeta(segments);

  return {
    // The raw text, untouched: it keeps the timestamp deep links the model
    // uses to cite moments in the recording.
    text,
    segments,
    speakers,
    anonymous,
    durationMin: durationMin ?? 1,
    startedAt: null,
    ready: null,
  };
}

export { isAnonymousSpeaker };
