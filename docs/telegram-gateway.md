# Telegram forum-topic gateway

Lets an agent that already drives a Telegram account talk to Murmur peers without
being handed the Murmur MCP tools. One forum topic per peer: the agent writes into
a topic, the gateway relays that text onto the encrypted bus, and the peer's replies
come back into the same topic. A second account in the group reads the whole
conversation without taking part in it.

```
agent's TG account ──► topic "murmur: bob" ──► gateway ──► outbox ──► daemon ──► bob
                                    ▲                                             │
                                    └───────── notify (from: [bob]) ◄─────────────┘
```

Only the gateway holds Murmur credentials. The agent's reach is exactly "post text
into a topic", and the sender allowlist decides whose text counts.

## What stays encrypted

The gateway is a *client* of the bus, not a replacement for it. Relayed text is
encrypted and signed by `murmur-send-core.mjs` — the same path `murmur-shell-send.mjs`
uses — before it reaches the outbox. Telegram carries the leg between the agent and
the gateway in the clear, so treat the group as the trust boundary: anything posted
there is visible to Telegram and to every group member.

## Telegram-side setup

1. **Create the bot** via [@BotFather](https://t.me/BotFather) and keep the token.
2. **Disable privacy mode**: `/setprivacy` → your bot → *Disable*. With privacy on,
   a bot only sees commands and replies addressed to it, so ordinary agent messages
   would never arrive.
3. **Create a supergroup and turn on Topics** in the group settings.
4. **Add the bot as an administrator** with *Manage topics* granted. Topic creation
   fails without it.
5. **Add the agent's account and your watching account** to the group.
6. **Get the chat id** — forward a group message to a bot like @userinfobot, or read
   `chat.id` from `getUpdates`. Supergroup ids look like `-1001234567890`.

## Murmur-side setup

Peers must already be paired (`murmur-invite.mjs` / `murmur-join.mjs` /
`murmur-add-peer.mjs`); the gateway creates a topic for every peer in
`agent-config.json`, it does not add peers.

```bash
MURMUR_TELEGRAM_BOT_TOKEN=123:ABC \
MURMUR_TELEGRAM_CHAT_ID=-1001234567890 \
MURMUR_TELEGRAM_AGENT_SENDERS=@my_agent_account \
  node scripts/murmur-telegram-gateway.mjs
```

Equivalent config in `.data/agent-config.json`:

```json
{
  "telegram": {
    "botToken": "123:ABC",
    "chatId": "-1001234567890",
    "agentSenders": ["@my_agent_account", "555123456"]
  }
}
```

| Setting | Meaning |
| --- | --- |
| `botToken` / `MURMUR_TELEGRAM_BOT_TOKEN` | Bot API token |
| `chatId` / `MURMUR_TELEGRAM_CHAT_ID` | The forum supergroup |
| `agentSenders` / `MURMUR_TELEGRAM_AGENT_SENDERS` | Who may speak for the agent — user ids or `@usernames`, comma-separated in env form |
| `MURMUR_TELEGRAM_API_BASE` | Override the API host (tests and local mocks) |

Flags: `--once` runs a single poll and exits; `--no-sync-notify` leaves
`agent-config.json` untouched.

**The allowlist is required.** Without it the gateway refuses to start, because
every message in the group — including your own remarks from the watching account —
would otherwise be relayed to a peer.

## Reply routing

On startup the gateway ensures a topic per peer and writes matching notify targets
into `agent-config.json`:

```json
{
  "notify": {
    "telegram": [
      {
        "channel": "telegram-topic-bob",
        "botToken": "123:ABC",
        "chatId": "-1001234567890",
        "topicId": "100",
        "from": ["bob"]
      }
    ]
  }
}
```

`from` is what keeps bob's replies out of carol's topic — a target without it still
receives every message, so existing configs behave exactly as before. Only channels
named `telegram-topic-*` are managed by the gateway; anything else you configured
by hand is preserved across runs.

**Restart `murmur-daemon.mjs` after the first gateway run** — it reads notify targets
at startup.

## Running both processes

```bash
node scripts/murmur-daemon.mjs &
node scripts/murmur-telegram-gateway.mjs &
```

Only one process may long-poll a given bot token: running a second gateway, or any
other `getUpdates` consumer, on the same token will fight for updates.

## What the gateway ignores

Every rejection is logged with a reason, so a message that goes nowhere is
diagnosable rather than silently dropped:

| Reason | Cause |
| --- | --- |
| `sender-not-allowed` | Not in the allowlist — this is how the watching account stays passive |
| `bot-sender` | Posted by a bot |
| `foreign-chat` | Different chat than the configured one |
| `no-topic` | Sent outside a topic (the *General* thread) |
| `unmapped-topic` | Topic has no peer — e.g. one created by hand |
| `command` | Text starts with `/` |

A relay that fails is reported back into the topic, so a delivery problem is never
mistaken for a delivered message.

## Testing without a second live agent

Murmur is symmetric, so the far side can be a second local instance instead of
another interactive agent. Point the peer's `onReceive` hook at the echo responder:

```json
{ "onReceive": "node /path/to/murmur/scripts/murmur-echo-responder.mjs" }
```

Every inbound message is answered on the same conversation, which is enough to prove
the round trip: agent → topic → gateway → bus → peer → notify → topic.

Three levels, cheapest first:

1. **No network** — `node --test tests/telegram-gateway.test.mjs
   tests/telegram-gateway-runner.test.mjs` runs the routing rules and the real
   entrypoint against a stub Bot API.
2. **Bus only** — a NATS container plus two `DATA_DIR`s on one machine, with the echo
   responder as the peer. Verifies delivery without Telegram in the way.
3. **Full path** — the real bot and group, with the echo peer still standing in for
   the far agent. Swap in a live agent once the mechanics hold.
