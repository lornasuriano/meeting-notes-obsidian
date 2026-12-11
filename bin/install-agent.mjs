#!/usr/bin/env node
/**
 * Installs (or removes) the launchd agent that runs the pipeline every 15
 * minutes. The plist is generated for the current user: paths to node, the
 * repo, the Claude CLI and the logs are filled in here, never hardcoded.
 *
 * Usage:
 *   ./bin/install-agent.mjs              install / reinstall and start it
 *   ./bin/install-agent.mjs --print      only print the plist
 *   ./bin/install-agent.mjs --uninstall  stop it and remove the plist
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ROOT, config, configProblems } from "../lib/config.mjs";

const LABEL = "com.meeting-notes.agent";
const INTERVAL_SECONDS = 15 * 60;

const plistFile = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const domain = `gui/${process.getuid()}`;
const argv = process.argv.slice(2);

// process.execPath is the resolved binary (e.g. Homebrew's versioned Cellar
// folder), which disappears on the next `brew upgrade`. Prefer the stable
// `node` found in PATH.
function stableNode() {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "node");
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.execPath;
}
const NODE = stableNode();

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function buildPlist() {
  const { username } = os.userInfo();
  const logs = path.join(ROOT, "logs");
  // launchd does not inherit the shell PATH: node, npx (for mcp-remote) and
  // claude must all be resolvable from here.
  const dirs = [
    path.dirname(NODE),
    path.dirname(config.claudePath),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ];
  const PATH = [...new Set(dirs.filter((d) => d && d !== "."))].join(":");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>${xml(NODE)}</string>
        <string>${xml(path.join(ROOT, "bin", "process-meetings.mjs"))}</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${xml(ROOT)}</string>

    <key>StartInterval</key>
    <integer>${INTERVAL_SECONDS}</integer>
    <key>RunAtLoad</key>
    <true/>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${xml(PATH)}</string>
        <key>HOME</key>
        <string>${xml(os.homedir())}</string>
        <!-- Claude Code keeps its credentials in the macOS Keychain and looks
             them up by $USER. launchd does not set USER, and without it
             "claude -p" fails with "Not logged in" and an empty stderr. -->
        <key>USER</key>
        <string>${xml(username)}</string>
        <key>LOGNAME</key>
        <string>${xml(username)}</string>
    </dict>

    <key>StandardOutPath</key>
    <string>${xml(path.join(logs, "launchd.out.log"))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(path.join(logs, "launchd.err.log"))}</string>

    <key>ProcessType</key>
    <string>Background</string>

    <!-- Vaults in iCloud Drive with "Optimize Mac Storage" can leave notes as
         placeholders. A launchd job does not download them by default and
         reading fails with EDEADLK ("Unknown system error -11"). -->
    <key>MaterializeDatalessFiles</key>
    <true/>
</dict>
</plist>
`;
}

function launchctl(...args) {
  try {
    execFileSync("launchctl", args, { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

if (argv.includes("--help") || argv.includes("-h")) {
  console.log("Usage: install-agent.mjs [--print | --uninstall]");
  process.exit(0);
}

if (argv.includes("--print")) {
  process.stdout.write(buildPlist());
  process.exit(0);
}

if (argv.includes("--uninstall")) {
  launchctl("bootout", `${domain}/${LABEL}`);
  if (fs.existsSync(plistFile)) fs.unlinkSync(plistFile);
  console.log(`Removed ${LABEL}. The pipeline no longer runs on its own.`);
  process.exit(0);
}

const problems = configProblems();
if (problems.length) {
  console.error(`Fix the configuration before installing the agent:\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}
if (!fs.existsSync(config.claudePath)) {
  console.error(`Claude Code CLI not found (looked for "${config.claudePath}"). Install it or set "claudePath" in config.json.`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(plistFile), { recursive: true });
fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
// Reinstalling: unload the old definition first, or bootstrap fails.
launchctl("bootout", `${domain}/${LABEL}`);
fs.writeFileSync(plistFile, buildPlist());

if (!launchctl("bootstrap", domain, plistFile)) {
  console.error(`Wrote ${plistFile} but launchctl could not load it. Try:\n  launchctl bootstrap ${domain} "${plistFile}"`);
  process.exit(1);
}

console.log(`Installed ${LABEL}: runs every ${INTERVAL_SECONDS / 60} minutes and once now.

  Status:        launchctl print ${domain}/${LABEL}
  Run now:       launchctl kickstart -k ${domain}/${LABEL}
  Logs:          ${path.join(ROOT, "logs")}
  Uninstall:     ./bin/install-agent.mjs --uninstall`);
