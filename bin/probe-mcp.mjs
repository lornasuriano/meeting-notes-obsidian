#!/usr/bin/env node
/**
 * Diagnostic tool: asks an MCP server which tools it has and what its
 * responses really look like.
 *
 * It exists because MCP servers don't publish their contract. Wispr Flow's
 * documents the URL and nothing else: no tool names, no parameters, no
 * response format. Without this, writing a parser is guesswork.
 *
 * It is deliberately noisier than the production client:
 *
 *   - it dumps each tool's full `inputSchema`, untruncated;
 *   - it dumps the ENTIRE `tools/call` envelope, not the concatenated text.
 *     The production client filters `type === "text"` and silently drops the
 *     rest, so a server that answers with `structuredContent` or
 *     `type: "json"` would look like it's returning nothing;
 *   - it passes through all of mcp-remote's stderr, including the URL you
 *     have to open in the browser to authorize.
 *
 * Run it BY HAND, in an interactive terminal: the first call to an
 * unauthorized server opens the browser and gives you 5 minutes to complete
 * the OAuth flow. Never from launchd.
 *
 * Usage:
 *   ./bin/probe-mcp.mjs --url https://api.fathom.ai/mcp
 *   ./bin/probe-mcp.mjs --url https://api.wisprflow.ai/connect/mcp \
 *       --tool list_meetings --args '{"max_pages":1}'
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The version is pinned: an mcp-remote release shouldn't be able to break the
// diagnostics right when you need them. See the README (Sources section).
const DEFAULT_PKG = "mcp-remote@0.14.3";

// Current versions store tokens in a single stable directory, not one per
// version. Any `mcp-remote-<ver>/` folders left in ~/.mcp-auth come from old
// versions and are no longer used.
const AUTH_DIR = path.join(os.homedir(), ".mcp-auth", "mcp-remote-v1");

/** mcp-remote names token files after the md5 of the server URL. */
function tokenFileFor(url) {
  return path.join(AUTH_DIR, `${crypto.createHash("md5").update(url).digest("hex")}_tokens.json`);
}

function parseArgs(argv) {
  const args = {
    url: null,
    pkg: DEFAULT_PKG,
    tool: null,
    toolArgs: {},
    timeoutMs: 300_000,
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--url":
        args.url = argv[++i];
        break;
      case "--pkg":
        args.pkg = argv[++i];
        break;
      case "--tool":
        args.tool = argv[++i];
        break;
      case "--args":
        try {
          args.toolArgs = JSON.parse(argv[++i]);
        } catch (err) {
          console.error(`--args is not valid JSON: ${err.message}`);
          process.exit(1);
        }
        break;
      case "--timeout":
        args.timeoutMs = Number(argv[++i]);
        break;
      case "--help":
      case "-h":
        console.log(`
Usage: probe-mcp.mjs --url <URL> [options]

  --url <URL>       MCP server to query (required).
  --pkg <spec>      mcp-remote version to use (default ${DEFAULT_PKG}).
  --tool <name>     Besides listing, call this tool and dump the raw response.
  --args '<json>'   Tool arguments, as a JSON object (default {}).
  --timeout <ms>    Per-request timeout (default 300000; high on purpose,
                    because the first initialize may wait on an OAuth flow).
  -h, --help        Show this help.

All output goes to stdout, so it can be redirected:
  ./bin/probe-mcp.mjs --url <URL> > docs/wispr-mcp.md
`);
        process.exit(0);
      default:
        console.error(`Unknown option: ${argv[i]}`);
        process.exit(1);
    }
  }

  if (!args.url) {
    console.error("Missing --url. Try --help.");
    process.exit(1);
  }
  return args;
}

/**
 * Minimal JSON-RPC client. Duplicated from the production one on purpose:
 * this one doesn't filter or normalize anything, which is exactly the point.
 */
class ProbeClient {
  #proc = null;
  #buffer = "";
  #pending = new Map();
  #nextId = 1;

  constructor({ url, pkg, timeoutMs }) {
    this.url = url;
    this.pkg = pkg;
    this.timeoutMs = timeoutMs;
  }

  async start() {
    this.#proc = spawn("npx", ["-y", this.pkg, this.url], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.#proc.stdout.setEncoding("utf8");
    this.#proc.stdout.on("data", (chunk) => this.#onStdout(chunk));

    // Unfiltered: this is where the authorization URL shows up, along with any
    // hint of why the server rejects the connection.
    this.#proc.stderr.setEncoding("utf8");
    this.#proc.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) console.log(`    │ ${line}`);
      }
    });

    this.#proc.on("exit", (code) => {
      const err = new Error(`mcp-remote exited unexpectedly (code ${code})`);
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.#pending.clear();
    });

    const initResult = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "meeting-notes-probe", version: "1.0.0" },
    });

    this.#send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return initResult;
  }

  request(method, params) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timeout (${this.timeoutMs}ms) waiting for ${method} response`));
      }, this.timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async stop() {
    if (!this.#proc) return;
    this.#proc.stdin.end();
    this.#proc.kill();
    this.#proc = null;
  }

  #send(message) {
    this.#proc.stdin.write(JSON.stringify(message) + "\n");
  }

  #onStdout(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf("\n")) !== -1) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // Non-JSON-RPC noise. In the probe we want to see it.
        console.log(`    │ (non-JSON stdout) ${line}`);
        continue;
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

function heading(text) {
  console.log(`\n## ${text}\n`);
}

function reportAuth(url, when) {
  const file = tokenFileFor(url);
  const exists = fs.existsSync(file);
  console.log(`- Token ${when}: ${exists ? "YES" : "NO"} — \`${file}\``);
  if (exists) {
    const { mtime, size } = fs.statSync(file);
    console.log(`  (${size} bytes, modified ${mtime.toISOString()})`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const client = new ProbeClient(args);

  console.log(`# Probe of ${args.url}`);
  console.log(`\n- Date: ${new Date().toISOString()}`);
  console.log(`- Package: \`${args.pkg}\``);
  reportAuth(args.url, "before");

  try {
    heading("initialize");
    const init = await client.start();
    console.log("```json");
    console.log(JSON.stringify(init, null, 2));
    console.log("```");

    heading("tools/list");
    const list = await client.request("tools/list", {});
    const tools = list?.tools ?? [];
    console.log(`${tools.length} tool(s).\n`);

    for (const tool of tools) {
      console.log(`### \`${tool.name}\`\n`);
      if (tool.description) console.log(`${tool.description}\n`);
      console.log("```json");
      console.log(JSON.stringify(tool.inputSchema ?? {}, null, 2));
      console.log("```\n");
    }

    if (args.tool) {
      heading(`tools/call → ${args.tool}`);
      console.log("Arguments:\n");
      console.log("```json");
      console.log(JSON.stringify(args.toolArgs, null, 2));
      console.log("```\n");

      const result = await client.request("tools/call", {
        name: args.tool,
        arguments: args.toolArgs,
      });

      // The whole envelope, not filtered by content type: that's the point of
      // the entire script.
      console.log("Full envelope:\n");
      console.log("```json");
      console.log(JSON.stringify(result, null, 2));
      console.log("```\n");

      const texts = (result?.content ?? []).filter((c) => c.type === "text");
      if (texts.length) {
        console.log("Text content, verbatim (for designing the parser):\n");
        console.log("```");
        console.log(texts.map((c) => c.text).join("\n"));
        console.log("```");
      }
    }
  } catch (err) {
    console.log(`\n**FAILED:** ${err.message}`);
    process.exitCode = 1;
  } finally {
    await client.stop();
    console.log("");
    reportAuth(args.url, "after");
  }
}

main().catch((err) => {
  console.error(`Unhandled error: ${err.stack ?? err.message}`);
  process.exit(1);
});
