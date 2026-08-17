#!/usr/bin/env node
// Standalone Murmur V2 sender for shell scripts and send-boundary services.
// Reads agent-config.json from DATA_DIR, encrypts/signs/enqueues an envelope.

import { readFileSync } from "node:fs";
import path from "node:path";
import { sendToPeer } from "./murmur-send-core.mjs";

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--to") opt.to = args[++i];
  else if (a === "--conv" || a === "--conversation") opt.conversationId = args[++i];
  else if (a === "--text") opt.text = args[++i];
  else if (a === "--text-file") opt.textFile = args[++i];
  else if (a === "--stdin") opt.stdin = true;
  else if (a === "--help" || a === "-h") opt.help = true;
}

if (opt.help || !opt.to || (!opt.text && !opt.textFile && !opt.stdin)) {
  process.stderr.write(
    "usage: murmur-shell-send.mjs --to <peer-id> (--text <txt> | --text-file <path> | --stdin) [--conv <id>]\n",
  );
  process.exit(1);
}

if (opt.textFile) {
  opt.text = readFileSync(opt.textFile, "utf8");
} else if (opt.stdin) {
  opt.text = readFileSync(0, "utf8");
}
const text = String(opt.text ?? "").trim();
if (!text) {
  process.stderr.write("error: text is empty\n");
  process.exit(1);
}

const dataDir = process.env.DATA_DIR || ".data";
const configPath = path.join(dataDir, "agent-config.json");
const dbPath = process.env.MURMUR_STORE_PATH ?? path.join(dataDir, "murmur.db");

let cfg;
try {
  cfg = JSON.parse(readFileSync(configPath, "utf8"));
} catch (err) {
  process.stderr.write(`error: cannot read ${configPath}: ${err.message}\n`);
  process.exit(2);
}

if (!cfg.peers?.[opt.to]) {
  process.stderr.write(`error: unknown peer '${opt.to}' in ${configPath}\n`);
  process.exit(2);
}

try {
  const result = await sendToPeer({
    config: cfg,
    dbPath,
    to: opt.to,
    text,
    conversationId: opt.conversationId,
  });

  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
} catch (err) {
  process.stderr.write(`error: enqueue failed: ${err.message}\n`);
  process.exit(3);
}
