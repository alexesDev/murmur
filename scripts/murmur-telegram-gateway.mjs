#!/usr/bin/env node
// Runner for the Telegram forum-topic gateway.
//
// Usage:
//   MURMUR_TELEGRAM_BOT_TOKEN=... MURMUR_TELEGRAM_CHAT_ID=-100... \
//   MURMUR_TELEGRAM_AGENT_SENDERS=@my_agent_account \
//     node scripts/murmur-telegram-gateway.mjs
//
// Flags:
//   --once            run a single getUpdates poll and exit (smoke checks)
//   --no-sync-notify  do not write topic notify targets back into agent-config.json
//
// See docs/telegram-gateway.md for the Telegram-side setup.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openSendStores, sendToPeer } from "./murmur-send-core.mjs";
import {
  TelegramApi,
  TelegramGateway,
  TopicStore,
  buildTopicNotifyTargets,
  ensureTopics,
  mergeNotifyTargets,
  normalizeAllowedSenders,
} from "./telegram-gateway.mjs";

const args = process.argv.slice(2);
const once = args.includes("--once");
const syncNotify = !args.includes("--no-sync-notify");

const log = (level, msg, fields = {}) => {
  const line = { ts: new Date().toISOString(), level, msg, ...fields };
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

const dataDir = process.env.DATA_DIR || ".data";
const configPath = path.join(dataDir, "agent-config.json");
const dbPath = process.env.MURMUR_STORE_PATH ?? path.join(dataDir, "murmur.db");

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
} catch (err) {
  process.stderr.write(`error: cannot read ${configPath}: ${err.message}\n`);
  process.exit(2);
}

const tg = config.telegram ?? {};
const botToken = tg.botToken || process.env.MURMUR_TELEGRAM_BOT_TOKEN;
const chatId = tg.chatId || process.env.MURMUR_TELEGRAM_CHAT_ID;
const allowedRaw = tg.agentSenders ?? process.env.MURMUR_TELEGRAM_AGENT_SENDERS;

const missing = [];
if (!botToken) missing.push("botToken (MURMUR_TELEGRAM_BOT_TOKEN)");
if (!chatId) missing.push("chatId (MURMUR_TELEGRAM_CHAT_ID)");
if (!allowedRaw) missing.push("agentSenders (MURMUR_TELEGRAM_AGENT_SENDERS)");
if (missing.length > 0) {
  process.stderr.write(`error: missing telegram config: ${missing.join(", ")}\n`);
  process.exit(2);
}

// Required, not optional: without it every human in the group — including the
// account watching the conversation — would have their messages relayed onto the bus.
const allowedSenders = normalizeAllowedSenders(allowedRaw);
if (allowedSenders.size === 0) {
  process.stderr.write("error: agentSenders resolved to an empty allowlist\n");
  process.exit(2);
}

const peerIds = Object.keys(config.peers ?? {});
if (peerIds.length === 0) {
  process.stderr.write(`error: no peers in ${configPath} — run murmur-add-peer.mjs first\n`);
  process.exit(2);
}

const api = new TelegramApi({
  botToken,
  ...(process.env.MURMUR_TELEGRAM_API_BASE ? { apiBase: process.env.MURMUR_TELEGRAM_API_BASE } : {}),
});
const store = new TopicStore(dbPath);
const { outbox, messageStore } = openSendStores(dbPath);

const me = await api.getMe();
log("info", "Gateway starting", {
  bot: me.username,
  chatId: String(chatId),
  agentId: config.agentId,
  peers: peerIds,
  allowedSenders: [...allowedSenders],
});

const topics = await ensureTopics({ api, store, chatId, peerIds, log });

if (syncNotify) {
  const targets = buildTopicNotifyTargets({ topics, botToken });
  const { config: nextConfig, changed } = mergeNotifyTargets(config, targets);
  if (changed) {
    writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
    log("warn", "Notify targets updated — restart murmur-daemon to pick them up", {
      configPath,
      channels: targets.map((t) => t.channel),
    });
  } else {
    log("info", "Notify targets already in sync", { channels: targets.map((t) => t.channel) });
  }
}

const gateway = new TelegramGateway({
  api,
  store,
  chatId,
  allowedSenders,
  agentConfig: config,
  dbPath,
  log,
  sendMessage: ({ to, text, msgId }) =>
    sendToPeer({ config, dbPath, to, text, msgId, outbox, messageStore }),
});

const shutdown = (signal) => {
  log("info", "Shutting down", { signal });
  gateway.stop();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (once) {
  const handled = await gateway.pollOnce();
  log("info", "Single poll complete", {
    updates: handled.length,
    relayed: handled.filter((h) => h.action === "relay").length,
  });
  store.close();
  process.exit(0);
}

log("info", "Polling for updates", {
  topics: topics.map((t) => ({ agentId: t.agentId, topicId: t.topicId })),
});
await gateway.start();
