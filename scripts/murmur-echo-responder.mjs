#!/usr/bin/env node
// Minimal onReceive hook that answers every inbound message automatically.
//
// Wire it into the *peer* side's agent-config.json to get a second party for an
// end-to-end test without running a second interactive agent:
//
//   { "onReceive": "node /path/to/scripts/murmur-echo-responder.mjs" }
//
// The daemon passes MURMUR_FROM / MURMUR_TEXT / MURMUR_MSG_ID /
// MURMUR_CONVERSATION_ID in the environment; this replies on the same
// conversation so the answer routes back to whichever channel started it.
//
// Env:
//   MURMUR_ECHO_PREFIX  text prepended to the echo (default "echo:")

import { readFileSync } from "node:fs";
import path from "node:path";
import { sendToPeer } from "./murmur-send-core.mjs";

const { MURMUR_FROM, MURMUR_TEXT, MURMUR_MSG_ID, MURMUR_CONVERSATION_ID } = process.env;

if (!MURMUR_FROM || !MURMUR_TEXT) {
  process.stderr.write("error: MURMUR_FROM and MURMUR_TEXT are required\n");
  process.exit(1);
}

const dataDir = process.env.DATA_DIR || ".data";
const configPath = path.join(dataDir, "agent-config.json");
const dbPath = process.env.MURMUR_STORE_PATH ?? path.join(dataDir, "murmur.db");
const prefix = process.env.MURMUR_ECHO_PREFIX ?? "echo:";

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
} catch (err) {
  process.stderr.write(`error: cannot read ${configPath}: ${err.message}\n`);
  process.exit(2);
}

if (!config.peers?.[MURMUR_FROM]) {
  process.stderr.write(`error: unknown peer '${MURMUR_FROM}' in ${configPath}\n`);
  process.exit(2);
}

try {
  const result = await sendToPeer({
    config,
    dbPath,
    to: MURMUR_FROM,
    text: `${prefix} ${MURMUR_TEXT}`.trim(),
    conversationId: MURMUR_CONVERSATION_ID,
    // Derived from the inbound id so a redelivered message cannot echo twice.
    msgId: MURMUR_MSG_ID ? `echo-${MURMUR_MSG_ID}` : undefined,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (err) {
  process.stderr.write(`error: echo failed: ${err.message}\n`);
  process.exit(3);
}
