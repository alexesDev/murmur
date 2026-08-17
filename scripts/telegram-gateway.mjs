// Telegram forum-topic gateway for Murmur.
//
// Runs one forum topic per peer agent inside a single supergroup. An operator's
// agent account writes into a topic; the gateway relays that text to the matching
// peer over the encrypted bus. Replies travel the other way through the daemon's
// existing notify targets (one per peer, filtered by `from`), so they land back in
// the topic they belong to.
//
// The gateway owns the topic<->peer mapping in its own small table rather than in
// ChannelRosterStore: the roster has no reverse index for an external thread id,
// and Telegram bookkeeping is a bridge concern, not a protocol one.

import { DatabaseSync } from "node:sqlite";

const TOPIC_CHANNEL_PREFIX = "telegram-topic";

export class TelegramApi {
  constructor({ botToken, apiBase = "https://api.telegram.org", fetchImpl } = {}) {
    if (!botToken) throw new Error("missing-bot-token");
    this.botToken = botToken;
    this.apiBase = apiBase;
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
  }

  async call(method, payload = {}) {
    const res = await this.fetchImpl(`${this.apiBase}/bot${this.botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`telegram-${method}-bad-json:${text.slice(0, 200)}`);
    }

    if (!res.ok || !parsed.ok) {
      throw new Error(
        `telegram-${method}-failed:${res.status}:${parsed.description ?? text.slice(0, 200)}`,
      );
    }
    return parsed.result;
  }

  getMe() {
    return this.call("getMe");
  }

  createForumTopic({ chatId, name, iconColor }) {
    return this.call("createForumTopic", {
      chat_id: chatId,
      name,
      ...(iconColor === undefined ? {} : { icon_color: iconColor }),
    });
  }

  sendMessage({ chatId, text, topicId }) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(topicId ? { message_thread_id: Number(topicId) } : {}),
    });
  }

  getUpdates({ offset, limit = 50, timeout = 25 }) {
    return this.call("getUpdates", {
      ...(offset === undefined ? {} : { offset }),
      limit,
      timeout,
      allowed_updates: ["message"],
    });
  }
}

export class TopicStore {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS telegram_topics (
        agent_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        topic_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (chat_id, topic_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_gateway_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  getByAgent(agentId) {
    const row = this.db
      .prepare("SELECT * FROM telegram_topics WHERE agent_id = ?")
      .get(agentId);
    return row ? this.#asRecord(row) : null;
  }

  getByTopic(chatId, topicId) {
    const row = this.db
      .prepare("SELECT * FROM telegram_topics WHERE chat_id = ? AND topic_id = ?")
      .get(String(chatId), Number(topicId));
    return row ? this.#asRecord(row) : null;
  }

  list() {
    return this.db
      .prepare("SELECT * FROM telegram_topics ORDER BY agent_id")
      .all()
      .map((row) => this.#asRecord(row));
  }

  put({ agentId, chatId, topicId, name, createdAt = new Date().toISOString() }) {
    this.db
      .prepare(
        `INSERT INTO telegram_topics (agent_id, chat_id, topic_id, name, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           chat_id = excluded.chat_id,
           topic_id = excluded.topic_id,
           name = excluded.name`,
      )
      .run(agentId, String(chatId), Number(topicId), name, createdAt);
    return this.getByAgent(agentId);
  }

  getOffset() {
    const row = this.db
      .prepare("SELECT value FROM telegram_gateway_state WHERE key = 'updates_offset'")
      .get();
    return row ? Number(row.value) : undefined;
  }

  setOffset(offset) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO telegram_gateway_state (key, value, updated_at)
         VALUES ('updates_offset', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(String(offset), now);
  }

  close() {
    this.db.close();
  }

  #asRecord(row) {
    return {
      agentId: row.agent_id,
      chatId: String(row.chat_id),
      topicId: Number(row.topic_id),
      name: row.name,
      createdAt: row.created_at,
    };
  }
}

/**
 * Normalise the identities allowed to speak for the agent. Accepts numeric user
 * ids and @usernames; everything is compared lowercased and without the leading @.
 */
export const normalizeAllowedSenders = (value) => {
  const list = Array.isArray(value) ? value : String(value ?? "").split(",");
  return new Set(
    list
      .map((entry) => String(entry ?? "").trim().replace(/^@/, "").toLowerCase())
      .filter(Boolean),
  );
};

const senderMatches = (from, allowed) => {
  if (!from) return false;
  const id = String(from.id ?? "").toLowerCase();
  const username = String(from.username ?? "").replace(/^@/, "").toLowerCase();
  return (id !== "" && allowed.has(id)) || (username !== "" && allowed.has(username));
};

/**
 * Decide what to do with one Telegram update. Pure on purpose — every rejection
 * path is unit-testable without touching the network or the bus.
 */
export const routeUpdate = ({ update, chatId, allowedSenders, resolveTopic }) => {
  const message = update?.message;
  if (!message) return { action: "ignore", reason: "not-a-message" };
  if (typeof message.text !== "string" || message.text.trim() === "") {
    return { action: "ignore", reason: "no-text" };
  }
  if (String(message.chat?.id ?? "") !== String(chatId)) {
    return { action: "ignore", reason: "foreign-chat" };
  }
  if (message.from?.is_bot) return { action: "ignore", reason: "bot-sender" };
  if (!senderMatches(message.from, allowedSenders)) {
    return { action: "ignore", reason: "sender-not-allowed" };
  }
  if (message.message_thread_id === undefined || message.message_thread_id === null) {
    return { action: "ignore", reason: "no-topic" };
  }
  if (message.text.trim().startsWith("/")) {
    return { action: "ignore", reason: "command" };
  }

  const topic = resolveTopic(message.message_thread_id);
  if (!topic) return { action: "ignore", reason: "unmapped-topic" };

  return {
    action: "relay",
    to: topic.agentId,
    text: message.text.trim(),
    // Deterministic id: a replayed update cannot enqueue the message twice,
    // because the outbox is keyed by msg_id.
    msgId: `tg-${message.chat.id}-${message.message_id}`,
    topicId: Number(message.message_thread_id),
  };
};

export const topicNameFor = (agentId) => `murmur: ${agentId}`;

/**
 * Create any missing topic so every configured peer has a thread. Idempotent:
 * peers already present in the store are left untouched.
 */
export const ensureTopics = async ({ api, store, chatId, peerIds, log = () => {} }) => {
  const result = [];
  for (const agentId of peerIds) {
    const existing = store.getByAgent(agentId);
    if (existing && existing.chatId === String(chatId)) {
      result.push(existing);
      continue;
    }
    const name = topicNameFor(agentId);
    const topic = await api.createForumTopic({ chatId, name });
    const record = store.put({
      agentId,
      chatId,
      topicId: topic.message_thread_id,
      name,
    });
    log("info", "Forum topic created", { agentId, topicId: record.topicId, name });
    result.push(record);
  }
  return result;
};

/**
 * Build the notify targets that route each peer's replies into its own topic.
 * Only entries under this gateway's channel prefix are produced, so merging them
 * into an existing config never disturbs targets the operator set up by hand.
 */
export const buildTopicNotifyTargets = ({ topics, botToken }) =>
  topics.map((topic) => ({
    channel: `${TOPIC_CHANNEL_PREFIX}-${topic.agentId}`,
    botToken,
    chatId: topic.chatId,
    topicId: String(topic.topicId),
    from: [topic.agentId],
  }));

/**
 * Merge gateway-owned notify targets into an agent config. Returns the new config
 * and whether anything actually changed, so the caller can skip a pointless write.
 */
export const mergeNotifyTargets = (config, targets) => {
  const next = { ...config, notify: { ...(config.notify ?? {}) } };
  const existing = Array.isArray(next.notify.telegram)
    ? next.notify.telegram
    : next.notify.telegram
      ? [next.notify.telegram]
      : [];

  const foreign = existing.filter(
    (entry) => !String(entry?.channel ?? "").startsWith(`${TOPIC_CHANNEL_PREFIX}-`),
  );
  const merged = [...foreign, ...targets];

  const changed = JSON.stringify(existing) !== JSON.stringify(merged);
  next.notify.telegram = merged;
  return { config: next, changed };
};

export class TelegramGateway {
  constructor({
    api,
    store,
    chatId,
    allowedSenders,
    agentConfig,
    dbPath,
    sendMessage,
    pollTimeoutSec = 25,
    log = () => {},
  }) {
    this.api = api;
    this.store = store;
    this.chatId = String(chatId);
    this.allowedSenders = allowedSenders;
    this.agentConfig = agentConfig;
    this.dbPath = dbPath;
    this.sendMessage = sendMessage;
    this.pollTimeoutSec = pollTimeoutSec;
    this.log = log;
    this.running = false;
  }

  resolveTopic(threadId) {
    return this.store.getByTopic(this.chatId, threadId);
  }

  async handleUpdate(update) {
    const decision = routeUpdate({
      update,
      chatId: this.chatId,
      allowedSenders: this.allowedSenders,
      resolveTopic: (threadId) => this.resolveTopic(threadId),
    });

    if (decision.action !== "relay") {
      this.log("debug", "Update ignored", {
        updateId: update?.update_id,
        reason: decision.reason,
      });
      return decision;
    }

    try {
      const sent = await this.sendMessage({
        to: decision.to,
        text: decision.text,
        msgId: decision.msgId,
      });
      this.log("info", "Relayed Telegram message to peer", {
        to: decision.to,
        msgId: sent.msgId,
        topicId: decision.topicId,
      });
      return { ...decision, result: sent };
    } catch (err) {
      this.log("error", "Relay failed", {
        to: decision.to,
        msgId: decision.msgId,
        error: err.message,
      });
      // Surfaced in the topic so a silent drop is never mistaken for delivery.
      await this.api
        .sendMessage({
          chatId: this.chatId,
          topicId: decision.topicId,
          text: `⚠️ murmur: не удалось отправить сообщение (${err.message})`,
        })
        .catch(() => {});
      return { ...decision, action: "failed", error: err.message };
    }
  }

  async pollOnce() {
    const offset = this.store.getOffset();
    const updates = await this.api.getUpdates({
      offset,
      timeout: this.pollTimeoutSec,
    });

    const handled = [];
    for (const update of updates) {
      handled.push(await this.handleUpdate(update));
      // Advance after each update: a crash mid-batch replays at most one message,
      // and the deterministic msgId makes that replay a no-op in the outbox.
      this.store.setOffset(update.update_id + 1);
    }
    return handled;
  }

  async start() {
    this.running = true;
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (err) {
        this.log("error", "Poll failed", { error: err.message });
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  stop() {
    this.running = false;
  }
}

export { TOPIC_CHANNEL_PREFIX };
