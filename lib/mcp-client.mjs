/**
 * Minimal MCP client, shared by all sources.
 *
 * Speaks JSON-RPC 2.0 over stdio to `mcp-remote`, which proxies the remote
 * server using the OAuth token cached in ~/.mcp-auth/. No API key needed: it
 * reuses the session you already authorized.
 *
 * Keeps ONE process alive for all of a source's calls, because npx startup
 * plus the handshake cost several seconds.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 90_000;

// Current versions of mcp-remote store tokens here, in a single stable
// directory. Any `mcp-remote-<ver>/` folders left in ~/.mcp-auth come from old
// versions and are no longer used.
const AUTH_DIR = path.join(os.homedir(), ".mcp-auth", "mcp-remote-v1");

/**
 * Path of a server's token file. mcp-remote names it after the md5 of the
 * URL. It lets us know whether there is cached auth BEFORE spawning: without
 * a token, mcp-remote opens the browser, and under launchd that means a
 * window in your face every 15 minutes or a hang until the timeout.
 */
export function tokenFileFor(url) {
  return path.join(AUTH_DIR, `${crypto.createHash("md5").update(url).digest("hex")}_tokens.json`);
}

export function hasCachedAuth(url) {
  return fs.existsSync(tokenFileFor(url));
}

// Every live client in the run. Orderly shutdown matters: `npx` is the parent
// and the actual `node .../mcp-remote` is the grandchild, so killing only the
// parent leaves orphans that pile up run after run.
const openClients = new Set();

export async function closeAll() {
  await Promise.all([...openClients].map((c) => c.stop()));
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    closeAll().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}

export class McpClient {
  #proc = null;
  #buffer = "";
  #pending = new Map(); // id -> { resolve, reject, timer }
  #nextId = 1;
  #ready = null;
  #onLog;

  /**
   * @param {string} url       MCP server URL.
   * @param {string} label     Human-readable name, for error messages.
   * @param {string} pkg       npm spec for mcp-remote. Pinned on purpose: a
   *                           release shouldn't be able to break the pipeline
   *                           without anyone deciding so.
   */
  constructor({ url, label, pkg = "mcp-remote@0.14.3", onLog = () => {} }) {
    this.url = url;
    this.label = label;
    this.pkg = pkg;
    this.#onLog = onLog;
  }

  /** Starts mcp-remote and completes the handshake. Idempotent. */
  async start() {
    if (this.#ready) return this.#ready;

    this.#ready = (async () => {
      openClients.add(this);
      this.#proc = spawn("npx", ["-y", this.pkg, this.url], {
        stdio: ["pipe", "pipe", "pipe"],
      });

      this.#proc.stdout.setEncoding("utf8");
      this.#proc.stdout.on("data", (chunk) => this.#onStdout(chunk));

      // mcp-remote writes its diagnostic noise to stderr. We only care when it
      // points to an authentication failure, which is the failure mode that
      // needs a human: re-authorize by running ./bin/probe-mcp.mjs in an
      // interactive terminal.
      this.#proc.stderr.setEncoding("utf8");
      this.#proc.stderr.on("data", (chunk) => {
        const text = String(chunk);
        if (/\b(401|403)\b|unauthor|forbidden|invalid[_ ]grant|auth(?:entication|orization)? (?:failed|error|required)|token (?:expired|refresh failed)/i.test(text)) {
          this.#onLog(`${this.label}: possible authentication problem → ${text.trim()}`);
        }
      });

      this.#proc.on("exit", (code) => {
        const err = new Error(`${this.label} mcp-remote exited unexpectedly (code ${code})`);
        for (const { reject, timer } of this.#pending.values()) {
          clearTimeout(timer);
          reject(err);
        }
        this.#pending.clear();
      });

      await this.#request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "meeting-notes", version: "1.0.0" },
      });

      this.#send({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();

    return this.#ready;
  }

  /**
   * Calls a tool and returns its concatenated text content.
   *
   * Fathom returns formatted text; Wispr returns JSON as text. Both arrive as
   * `content[].type === "text"`, so each source then decides whether to parse
   * with regexes or with JSON.parse.
   */
  async callTool(name, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    await this.start();
    const result = await this.#request("tools/call", { name, arguments: args }, { timeoutMs });

    if (result?.isError) {
      const detail = (result.content ?? []).map((c) => c.text ?? "").join("\n").trim();
      throw new Error(`${this.label} tool ${name} returned an error: ${detail || "(no details)"}`);
    }

    return (result?.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
  }

  /** Same as callTool, but for servers that return JSON. */
  async callToolJson(name, args, options) {
    const text = await this.callTool(name, args, options);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`${this.label} tool ${name} did not return valid JSON: ${err.message}`);
    }
  }

  /**
   * Closes the process and waits until it is really dead. SIGTERM first and
   * SIGKILL after 2 seconds, because a hung mcp-remote would block the end of
   * the run.
   */
  async stop() {
    const proc = this.#proc;
    openClients.delete(this);
    if (!proc) return;

    this.#proc = null;
    this.#ready = null;

    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 2_000);

      proc.once("exit", done);
      try {
        proc.stdin.end();
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  // --- internals ---

  #send(message) {
    this.#proc.stdin.write(JSON.stringify(message) + "\n");
  }

  #request(method, params, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timeout (${timeoutMs}ms) waiting for ${method} response from ${this.label}`));
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  #onStdout(chunk) {
    this.#buffer += chunk;

    // JSON-RPC messages arrive newline-delimited.
    let index;
    while ((index = this.#buffer.indexOf("\n")) !== -1) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // not a JSON-RPC line; ignore it
      }

      if (message.id == null || !this.#pending.has(message.id)) continue;

      const { resolve, reject, timer } = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      clearTimeout(timer);

      if (message.error) reject(new Error(`JSON-RPC error: ${JSON.stringify(message.error)}`));
      else resolve(message.result);
    }
  }
}
