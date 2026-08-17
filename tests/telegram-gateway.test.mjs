import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TelegramApi,
  TelegramGateway,
  TopicStore,
  buildTopicNotifyTargets,
  ensureTopics,
  mergeNotifyTargets,
  normalizeAllowedSenders,
  routeUpdate,
  topicNameFor,
} from "../scripts/telegram-gateway.mjs";
import { normalizeNotifyTargets, selectTargetsFor } from "../scripts/notify-router.mjs";

const CHAT_ID = "-1001234567890";

const withStore = async (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "murmur-tg-gateway-"));
  const store = new TopicStore(path.join(dir, "murmur.db"));
  try {
    return await fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

const fakeFetch = (handlers) => {
  const calls = [];
  const impl = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    const handler = handlers[method];
    const result = typeof handler === "function" ? handler(body) : handler;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, result: result ?? {} }),
    };
  };
  return { impl, calls };
};

const message = (over = {}) => ({
  update_id: 100,
  message: {
    message_id: 7,
    date: 1,
    chat: { id: CHAT_ID },
    message_thread_id: 42,
    text: "проверь этот PR",
    from: { id: 555, username: "my_agent", is_bot: false },
    ...over,
  },
});

const allowed = normalizeAllowedSenders("@my_agent");
const resolveTopic = (threadId) => (Number(threadId) === 42 ? { agentId: "agent-bob" } : null);

const route = (update) => routeUpdate({ update, chatId: CHAT_ID, allowedSenders: allowed, resolveTopic });

test("routeUpdate relays a message from an allowed sender in a mapped topic", () => {
  const decision = route(message());
  assert.equal(decision.action, "relay");
  assert.equal(decision.to, "agent-bob");
  assert.equal(decision.text, "проверь этот PR");
  assert.equal(decision.topicId, 42);
  assert.equal(decision.msgId, `tg-${CHAT_ID}-7`);
});

test("routeUpdate ignores the watching account", () => {
  const decision = route(message({ from: { id: 999, username: "alexey", is_bot: false } }));
  assert.equal(decision.action, "ignore");
  assert.equal(decision.reason, "sender-not-allowed");
});

test("routeUpdate ignores bots, other chats, untracked topics and the General thread", () => {
  assert.equal(route(message({ from: { id: 555, username: "my_agent", is_bot: true } })).reason, "bot-sender");
  assert.equal(route(message({ chat: { id: "-100999" } })).reason, "foreign-chat");
  assert.equal(route(message({ message_thread_id: 77 })).reason, "unmapped-topic");
  assert.equal(route(message({ message_thread_id: undefined })).reason, "no-topic");
  assert.equal(route(message({ text: "/start" })).reason, "command");
  assert.equal(route(message({ text: "   " })).reason, "no-text");
  assert.equal(route({ update_id: 1 }).reason, "not-a-message");
});

test("normalizeAllowedSenders matches by id or username, case- and @-insensitive", () => {
  const set = normalizeAllowedSenders(["@Agent_One", " 12345 "]);
  const byUsername = routeUpdate({
    update: message({ from: { id: 1, username: "agent_one", is_bot: false } }),
    chatId: CHAT_ID,
    allowedSenders: set,
    resolveTopic,
  });
  const byId = routeUpdate({
    update: message({ from: { id: 12345, is_bot: false } }),
    chatId: CHAT_ID,
    allowedSenders: set,
    resolveTopic,
  });
  assert.equal(byUsername.action, "relay");
  assert.equal(byId.action, "relay");
});

test("TopicStore maps both directions and survives reopen", async () => {
  await withStore((store) => {
    store.put({ agentId: "agent-bob", chatId: CHAT_ID, topicId: 42, name: topicNameFor("agent-bob") });
    assert.equal(store.getByAgent("agent-bob").topicId, 42);
    assert.equal(store.getByTopic(CHAT_ID, 42).agentId, "agent-bob");
    assert.equal(store.getByTopic(CHAT_ID, 43), null);

    store.setOffset(11);
    assert.equal(store.getOffset(), 11);
  });
});

test("ensureTopics creates only missing topics", async () => {
  await withStore(async (store) => {
    store.put({ agentId: "agent-bob", chatId: CHAT_ID, topicId: 42, name: "murmur: agent-bob" });
    let nextThread = 90;
    const { impl, calls } = fakeFetch({
      createForumTopic: () => ({ message_thread_id: nextThread++ }),
    });
    const api = new TelegramApi({ botToken: "T", fetchImpl: impl });

    const topics = await ensureTopics({
      api,
      store,
      chatId: CHAT_ID,
      peerIds: ["agent-bob", "agent-carol"],
    });

    assert.equal(calls.filter((c) => c.method === "createForumTopic").length, 1);
    assert.deepEqual(
      topics.map((t) => [t.agentId, t.topicId]),
      [["agent-bob", 42], ["agent-carol", 90]],
    );
  });
});

test("gateway relays into the bus and advances the update offset", async () => {
  await withStore(async (store) => {
    store.put({ agentId: "agent-bob", chatId: CHAT_ID, topicId: 42, name: "murmur: agent-bob" });
    const { impl } = fakeFetch({ getUpdates: () => [message()], sendMessage: {} });
    const sent = [];

    const gateway = new TelegramGateway({
      api: new TelegramApi({ botToken: "T", fetchImpl: impl }),
      store,
      chatId: CHAT_ID,
      allowedSenders: allowed,
      sendMessage: async (input) => {
        sent.push(input);
        return { msgId: input.msgId, to: input.to, status: "queued" };
      },
    });

    const handled = await gateway.pollOnce();
    assert.equal(handled.length, 1);
    assert.equal(handled[0].action, "relay");
    assert.deepEqual(sent, [{ to: "agent-bob", text: "проверь этот PR", msgId: `tg-${CHAT_ID}-7` }]);
    assert.equal(store.getOffset(), 101);
  });
});

test("gateway reports a failed relay back into the topic instead of dropping it", async () => {
  await withStore(async (store) => {
    store.put({ agentId: "agent-bob", chatId: CHAT_ID, topicId: 42, name: "murmur: agent-bob" });
    const { impl, calls } = fakeFetch({ getUpdates: () => [message()], sendMessage: {} });

    const gateway = new TelegramGateway({
      api: new TelegramApi({ botToken: "T", fetchImpl: impl }),
      store,
      chatId: CHAT_ID,
      allowedSenders: allowed,
      sendMessage: async () => {
        throw new Error("unknown-peer:agent-bob");
      },
    });

    const [result] = await gateway.pollOnce();
    assert.equal(result.action, "failed");
    const warning = calls.find((c) => c.method === "sendMessage");
    assert.equal(warning.body.message_thread_id, 42);
    assert.match(warning.body.text, /unknown-peer/);
    assert.equal(store.getOffset(), 101);
  });
});

test("topic notify targets route each peer's replies to its own topic", () => {
  const topics = [
    { agentId: "agent-bob", chatId: CHAT_ID, topicId: 42 },
    { agentId: "agent-carol", chatId: CHAT_ID, topicId: 90 },
  ];
  const targets = normalizeNotifyTargets({
    telegram: buildTopicNotifyTargets({ topics, botToken: "T" }),
  });

  const forBob = selectTargetsFor({ from: "agent-bob" }, targets);
  assert.equal(forBob.length, 1);
  assert.equal(forBob[0].topicId, "42");

  const forCarol = selectTargetsFor({ from: "agent-carol" }, targets);
  assert.equal(forCarol.length, 1);
  assert.equal(forCarol[0].topicId, "90");

  assert.equal(selectTargetsFor({ from: "agent-dave" }, targets).length, 0);
});

test("unfiltered targets keep receiving everything", () => {
  const targets = normalizeNotifyTargets({
    telegram: [
      { channel: "all", botToken: "T", chatId: CHAT_ID },
      { channel: "telegram-topic-agent-bob", botToken: "T", chatId: CHAT_ID, topicId: "42", from: ["agent-bob"] },
    ],
  });

  assert.deepEqual(
    selectTargetsFor({ from: "agent-bob" }, targets).map((t) => t.channel),
    ["all", "telegram-topic-agent-bob"],
  );
  assert.deepEqual(
    selectTargetsFor({ from: "agent-carol" }, targets).map((t) => t.channel),
    ["all"],
  );
});

test("mergeNotifyTargets replaces gateway channels and preserves hand-written ones", () => {
  const config = {
    agentId: "alice",
    notify: {
      telegram: [
        { channel: "ops", botToken: "T", chatId: "-100777" },
        { channel: "telegram-topic-agent-bob", botToken: "T", chatId: CHAT_ID, topicId: "1", from: ["agent-bob"] },
      ],
    },
  };

  const targets = buildTopicNotifyTargets({
    topics: [{ agentId: "agent-bob", chatId: CHAT_ID, topicId: 42 }],
    botToken: "T",
  });
  const { config: next, changed } = mergeNotifyTargets(config, targets);

  assert.equal(changed, true);
  assert.deepEqual(next.notify.telegram.map((t) => t.channel), ["ops", "telegram-topic-agent-bob"]);
  assert.equal(next.notify.telegram[1].topicId, "42");

  const again = mergeNotifyTargets(next, targets);
  assert.equal(again.changed, false);
});
