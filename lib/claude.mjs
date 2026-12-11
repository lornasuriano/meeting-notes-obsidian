/**
 * Running Claude Code headless (`claude -p`) and reading what it returns.
 *
 * No API key: it uses the Claude Code login of the machine. It runs with no MCP
 * servers (`--strict-mcp-config` with an empty config) because everything it
 * needs is already in the prompt: it needs no tools, and that keeps the system
 * prompt smaller and the call cheaper.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Sends the prompt on stdin and resolves with the result text and its cost. */
export function runClaude(prompt, { bin, model, timeoutMs, cwd }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      bin,
      [
        "-p",
        "--model", model,
        "--output-format", "json",
        "--strict-mcp-config",
        "--mcp-config", JSON.stringify({ mcpServers: {} }),
      ],
      { stdio: ["pipe", "pipe", "pipe"], cwd },
    );

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c));
    proc.stderr.on("data", (c) => (stderr += c));

    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`Timed out (${timeoutMs} ms) waiting for Claude`));
    }, timeoutMs);

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err.code === "ENOENT"
        ? new Error(`Claude Code CLI not found at "${bin}". Install it or set "claudePath" in config.json.`)
        : err);
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        // The CLI sometimes fails writing the reason to stdout as JSON and
        // leaves stderr empty. Looking only at stderr left the error as
        // "code 1: " with no clue of what happened.
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(" | ").slice(0, 800);
        reject(new Error(`claude exited with code ${code}: ${detail || "(no stderr or stdout)"}`));
        return;
      }
      try {
        const payload = JSON.parse(stdout);
        if (payload.is_error) {
          reject(new Error(`claude returned an error: ${payload.result ?? "(no detail)"}`));
          return;
        }
        resolve({
          text: payload.result ?? "",
          costUsd: payload.total_cost_usd ?? 0,
          stopReason: payload.stop_reason ?? null,
        });
      } catch (err) {
        reject(new Error(`Could not parse claude's output: ${err.message}`));
      }
    });

    proc.stdin.end(prompt);
  });
}

/** Fills `{{KEY}}` placeholders. */
export function renderPrompt(template, values) {
  return Object.entries(values).reduce(
    (acc, [key, value]) => acc.replaceAll(`{{${key}}}`, String(value)),
    template,
  );
}

/**
 * Takes a `---NAME---` … `---END-NAME---` block out of `text`.
 *
 * The end marker is optional (a block at the very end often comes without it).
 * The opening line ends in `[ \t]*\n` and not `\s*\n` on purpose: with `\s*`
 * an empty block ate the newline the end marker needed, the end marker stopped
 * matching and ended up stored as content.
 *
 * Returns `{ content, rest }`; `content` is null if the block is not there.
 */
export function takeBlock(text, name) {
  const re = new RegExp(`\\n?-{3,}${name}-{3,}[ \\t]*\\n([\\s\\S]*?)(?:\\n?-{3,}END-${name}-{3,}|\\s*$)`);
  const m = text.match(re);
  if (!m) return { content: null, rest: text };
  return { content: m[1], rest: text.slice(0, m.index) + text.slice(m.index + m[0].length) };
}

/** The lines of a `- item` list block, cleaned, without stray markers. */
export function listLines(content, max = Infinity) {
  return String(content ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
    .filter(Boolean)
    // Safety net: a delimiter that slipped through is never an item.
    .filter((l) => !/^-{2,}\s*(END-)?[A-Z-]+-{2,}/.test(l))
    .slice(0, max);
}

/**
 * Keeps a model answer that didn't have the expected format, so it can be
 * looked at without paying for another run. `.log` on purpose: log rotation
 * picks it up and they don't pile up.
 */
export function dumpUnparsed(logsDir, text, prefix = "unparsed-response") {
  const file = path.join(logsDir, `${prefix}-${Date.now()}.log`);
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(file, text);
  } catch { /* diagnostics must never break the run */ }
  return file;
}
