// Shared Murmur outbound path: encrypt, sign, enqueue to the outbox and record
// the message locally. Extracted from murmur-shell-send.mjs so the CLI and the
// Telegram gateway enqueue byte-identical envelopes instead of drifting apart.

import { randomUUID } from "node:crypto";
import { SQLiteDedupeOutboxStore, SQLiteMessageStore, stableEnvelopePayload } from "@murmurv2/core";
import { encryptPayload, signEnvelope } from "@murmurv2/security";

export const defaultConversationId = (agentId, to) => `dm:${agentId}:${to}`;

/**
 * Long-running callers (the gateway) should pass `outbox`/`messageStore` so the
 * SQLite handles are opened once instead of per message. One-shot callers (the
 * CLI) can omit them and get a fresh pair.
 */
export const openSendStores = (dbPath) => {
  const outbox = new SQLiteDedupeOutboxStore(dbPath);
  outbox.db?.exec?.("PRAGMA busy_timeout=5000;");
  const messageStore = new SQLiteMessageStore(dbPath);
  messageStore.db?.exec?.("PRAGMA busy_timeout=5000;");
  return { outbox, messageStore };
};

export const sendToPeer = async ({
  config,
  dbPath,
  to,
  text,
  conversationId,
  msgId,
  outbox,
  messageStore,
}) => {
  const peer = config?.peers?.[to];
  if (!peer) throw new Error(`unknown-peer:${to}`);

  const body = String(text ?? "").trim();
  if (!body) throw new Error("empty-text");

  const finalMsgId = msgId ?? randomUUID();
  const finalConversationId = conversationId || defaultConversationId(config.agentId, to);
  const createdAt = new Date().toISOString();

  const encrypted = await encryptPayload(
    body,
    peer.encryption.publicKey,
    config.keys.encryption.privateKey,
  );

  const envelope = {
    schemaVersion: "1.0",
    msgId: finalMsgId,
    conversationId: finalConversationId,
    senderAgentId: config.agentId,
    recipients: [to],
    createdAt,
    payloadCiphertext: encrypted.ciphertext,
    payloadNonce: encrypted.nonce,
    signature: "",
  };
  envelope.signature = await signEnvelope(
    stableEnvelopePayload(envelope),
    config.keys.signing.privateKey,
  );

  const stores = outbox && messageStore ? { outbox, messageStore } : openSendStores(dbPath);

  await stores.outbox.enqueue(peer.subject, envelope);
  await stores.messageStore.append({
    conversationId: finalConversationId,
    msgId: finalMsgId,
    direction: "outbound",
    sender: config.agentId,
    text: body,
    createdAt,
    transport: "nats",
  });

  return { msgId: finalMsgId, to, conversationId: finalConversationId, status: "queued" };
};
