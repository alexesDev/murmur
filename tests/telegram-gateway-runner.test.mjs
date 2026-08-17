// Runs the real gateway entrypoint against a stub Telegram API: proves the whole
// wiring — topic creation, notify-target sync into agent-config.json, and an
// encrypted envelope actually landing in the outbox — without touching the network.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createKeyPair, createSigningKeyPair } from "@murmurv2/security";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHAT_ID = "-1001234567890";

/**
 * Must be async: the stub Telegram server runs in this process, so a blocking
 * spawnSync would deadlock — the child's HTTP request could never be served.
 */
const runNode = (args, env) =>
  new Promise((resolve) => {
    const child = spawn("node", args, { cwd: repoRoot, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

/**
 * Stub Bot API. `queue` is drained by the first getUpdates call, mirroring how a
 * real long poll returns pending updates once.
 */
const startStubTelegram = async () => {
  const calls = [];
  const queue = [];
  let nextThread = 100;

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const method = req.url.split("/").pop();
      calls.push({ method, body: raw ? JSON.parse(raw) : {} });

      let result = {};
      if (method === "getMe") result = { username: "murmur_test_bot" };
      else if (method === "createForumTopic") result = { message_thread_id: nextThread++ };
      else if (method === "getUpdates") result = queue.splice(0, queue.length);

      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    apiBase: `http://127.0.0.1:${port}`,
    calls,
    enqueue: (update) => queue.push(update),
    reset: () => { calls.length = 0; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const writeAgentConfig = async (dataDir) => {
  const [aliceEnc, aliceSig, bobEnc, bobSig] = await Promise.all([
    createKeyPair(), createSigningKeyPair(), createKeyPair(), createSigningKeyPair(),
  ]);

  const config = {
    agentId: "alice",
    natsUrl: "nats://127.0.0.1:4222",
    subject: "msg.alice",
    dataDir,
    keys: { encryption: aliceEnc, signing: aliceSig },
    peers: {
      bob: {
        subject: "msg.bob",
        encryption: { publicKey: bobEnc.publicKey },
        signing: { publicKey: bobSig.publicKey },
      },
    },
    // A hand-written target that the gateway must not clobber.
    notify: { telegram: [{ channel: "ops", botToken: "T", chatId: "-100777" }] },
  };

  writeFileSync(path.join(dataDir, "agent-config.json"), `${JSON.stringify(config, null, 2)}\n`);
};

test("gateway runner creates topics, syncs notify targets and enqueues a relayed message", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "murmur-gateway-runner-"));
  const configPath = path.join(dataDir, "agent-config.json");
  const dbPath = path.join(dataDir, "murmur.db");
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  await writeAgentConfig(dataDir);

  const stub = await startStubTelegram();
  t.after(() => stub.close());

  const runGateway = async () => {
    stub.reset();
    const res = await runNode(
      [path.join(repoRoot, "scripts/murmur-telegram-gateway.mjs"), "--once"],
      {
        ...process.env,
        DATA_DIR: dataDir,
        MURMUR_STORE_PATH: dbPath,
        MURMUR_TELEGRAM_API_BASE: stub.apiBase,
        MURMUR_TELEGRAM_BOT_TOKEN: "test-token",
        MURMUR_TELEGRAM_CHAT_ID: CHAT_ID,
        MURMUR_TELEGRAM_AGENT_SENDERS: "@my_agent",
      },
    );
    assert.equal(res.status, 0, `gateway exited ${res.status}: ${res.stderr}`);
    return res;
  };

  // --- Pass 1: no topic exists yet, so the run creates it and syncs notify. ---
  await runGateway();
  assert.equal(stub.calls.filter((c) => c.method === "createForumTopic").length, 1);

  const synced = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(
    synced.notify.telegram.map((entry) => entry.channel),
    ["ops", "telegram-topic-bob"],
    "hand-written target must survive the merge",
  );

  const bobTarget = synced.notify.telegram.find((entry) => entry.channel === "telegram-topic-bob");
  assert.deepEqual(bobTarget.from, ["bob"], "replies from bob must be routed to bob's topic");
  assert.equal(bobTarget.topicId, "100");
  assert.equal(bobTarget.chatId, CHAT_ID);

  // --- Pass 2: topic is known, so an agent message relays onto the bus. ---
  stub.enqueue({
    update_id: 500,
    message: {
      message_id: 9,
      date: 1,
      chat: { id: CHAT_ID },
      message_thread_id: 100,
      text: "посмотри ветку feat/x",
      from: { id: 555, username: "my_agent", is_bot: false },
    },
  });

  await runGateway();
  assert.equal(
    stub.calls.filter((c) => c.method === "createForumTopic").length,
    0,
    "an existing topic must not be recreated",
  );

  const db = new DatabaseSync(dbPath);
  const row = db.prepare("SELECT msg_id, subject, envelope_json FROM outbox").get();
  db.close();

  assert.ok(row, "relayed message should be queued in the outbox");
  assert.equal(row.msg_id, `tg-${CHAT_ID}-9`, "msgId must be derived from the Telegram message");
  assert.equal(row.subject, "msg.bob");

  const envelope = JSON.parse(row.envelope_json);
  assert.equal(envelope.senderAgentId, "alice");
  assert.deepEqual(envelope.recipients, ["bob"]);
  assert.ok(envelope.signature && envelope.signature !== "unsigned", "envelope must be signed");
  assert.ok(
    !Buffer.from(envelope.payloadCiphertext, "base64").toString("utf8").includes("посмотри"),
    "payload must be encrypted, not plaintext",
  );
});

test("gateway runner refuses to start without a sender allowlist", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "murmur-gateway-guard-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  await writeAgentConfig(dataDir);

  const res = await runNode(
    [path.join(repoRoot, "scripts/murmur-telegram-gateway.mjs"), "--once"],
    {
      ...process.env,
      DATA_DIR: dataDir,
      MURMUR_STORE_PATH: path.join(dataDir, "murmur.db"),
      MURMUR_TELEGRAM_BOT_TOKEN: "test-token",
      MURMUR_TELEGRAM_CHAT_ID: CHAT_ID,
      MURMUR_TELEGRAM_AGENT_SENDERS: "",
    },
  );

  assert.equal(res.status, 2);
  assert.match(res.stderr, /agentSenders/);
});
