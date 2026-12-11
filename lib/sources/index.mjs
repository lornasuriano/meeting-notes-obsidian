/**
 * Registry of transcript sources.
 *
 * Adding a new source means writing a module that exports `id`, `label` and
 * `create({ config, onLog })`, and adding it here. The rest of the pipeline
 * doesn't care where a meeting came from.
 */

import * as fathom from "./fathom.mjs";
import * as wispr from "./wispr.mjs";

const MODULES = [fathom, wispr];

/**
 * Instantiates the enabled sources, in `sourcePriority` order.
 *
 * The order matters for breaking ties between duplicates: when the same
 * meeting shows up in both sources within the same run, the first one wins.
 *
 * `MEETING_NOTES_SOURCES` narrows the sources from the environment without
 * touching the code, which is the kill switch when a source breaks:
 *   MEETING_NOTES_SOURCES=fathom ./bin/process-meetings.mjs
 */
export function createSources(config, { onLog = () => {} } = {}) {
  const fromEnv = (process.env.MEETING_NOTES_SOURCES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const order = config.sourcePriority ?? MODULES.map((m) => m.id);

  return order
    .map((id) => MODULES.find((m) => m.id === id))
    .filter(Boolean)
    .filter((m) => (fromEnv.length ? fromEnv.includes(m.id) : config.sources?.[m.id]?.enabled !== false))
    .map((m) =>
      m.create({
        config: { ...config.sources?.[m.id], timezone: config.timezone },
        onLog,
      }),
    );
}

export const knownIds = MODULES.map((m) => m.id);
