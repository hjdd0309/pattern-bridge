/**
 * Copies the agent instruction files kept in this repo (openclaw/workspace/)
 * into OpenClaw's workspace, where OpenClaw reads them at every session start.
 * The repo is the source of truth; OpenClaw's workspace also holds personal
 * data it writes itself (memory, dream diary), which stays out of the repo.
 *
 * Files are compared and written with LF line endings: git on Windows checks
 * them out as CRLF (core.autocrlf), which alone is not a change.
 * An existing file that differs is kept as <name>.bak first. Restart the
 * Gateway afterwards (openclaw gateway restart) so new sessions pick it up.
 *
 * Usage: npm run openclaw:workspace [-- --dry-run]
 * Target: $OPENCLAW_WORKSPACE, else ~/.openclaw/workspace
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const FILES = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"];

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, "../openclaw/workspace");
const target = process.env["OPENCLAW_WORKSPACE"] || path.join(os.homedir(), ".openclaw", "workspace");
const dryRun = process.argv.includes("--dry-run");

const CRLF = /\r\n/g;
const toLf = (text: string): string => text.replace(CRLF, "\n");

if (!fs.existsSync(target)) {
  console.error(`OpenClaw workspace not found: ${target} (set OPENCLAW_WORKSPACE or run OpenClaw onboarding first)`);
  process.exit(1);
}

for (const name of FILES) {
  const from = path.join(source, name);
  const to = path.join(target, name);
  const next = toLf(fs.readFileSync(from, "utf8"));
  const raw = fs.existsSync(to) ? fs.readFileSync(to, "utf8") : null;
  const current = raw === null ? null : toLf(raw);
  if (current !== null && current === next) {
    console.log(`same     ${name}`);
    continue;
  }
  if (dryRun) {
    console.log(`would ${raw !== null ? "update" : "add   "} ${name}`);
    continue;
  }
  if (raw !== null) fs.writeFileSync(`${to}.bak`, raw);
  fs.writeFileSync(to, next);
  console.log(`${raw !== null ? "updated" : "added  "} ${name}${raw !== null ? ` (previous kept as ${name}.bak)` : ""}`);
}
if (!dryRun) console.log("Restart the Gateway so new sessions use these files: openclaw gateway restart");
