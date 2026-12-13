# 009 WeCom Source

This opt-in Source uses the [WeCom AI Bot WebSocket protocol](https://developer.work.weixin.qq.com/document/path/101463) and the [official Node SDK](https://github.com/WecomTeam/aibot-node-sdk), not a group webhook, chat archive, or a normal enterprise app. It works alongside GitHub and Feishu. It does not change ticket state, mandates, executors or the core routing rules.

## Operator setup

1. Complete the ordinary SuperAgent deployment first. Create a **separate** WeCom AI Bot in API mode with WebSocket enabled. Do not run two clients with the same Bot ID.
2. Inject `DSH_SUPERAGENT_WECOM_BOT_ID` and `DSH_SUPERAGENT_WECOM_BOT_SECRET` in the host service environment. Neither credential goes in Source settings, Ticket variables, or Git. Run the service under a dedicated OS account rather than assuming that the upstream worker's directory is a sandbox.
3. Enable the bundle entry `dsh-superagent-wecom` in the DSH profile patch:
   ```yaml
   - id: dsh-superagent-wecom
     disabled: false
   ```
4. In the SuperAgent panel, enable WeCom direct messages and/or add explicit group chat IDs in Sources. Under Eval → On each Source → WeCom, add the operator's WeCom userid to **WeCom users who may originate work**. Defaults listen to nothing. Send a DM or mention the bot in a configured group. Inspect Source status, Trigger, Decision and Ticket in the panel. The default WebSocket endpoint is managed by the SDK.

## Domain mapping

| SuperAgent | WeCom AI Bot |
|---|---|
| Source | One authenticated Bot ID. The operator supplies the credential; changing bots requires restarting the runtime. |
| Trigger | One authenticated message callback; stable ID from Bot ID and native `msgid`. Malformed payloads and other Bot IDs are ignored. |
| Actor / admission | Source-native `from.userid`; DMs and group callbacks addressed to the bot enter the existing admission and mandate logic. There is no cross-platform identity mapping or group member sync. |
| Thread | DM: Bot ID + sender. Group: Bot ID + group chatid + sender. WeCom does not supply a Feishu-style topic ID. Different group senders cannot accidentally attach to one another's tasks through the fallback. |
| Reply Channel | Stable address containing Bot ID and recipient (userid for a DM, chatid for a group). No short-lived request ID or signed callback URL is stored. |
| Context | Original text, voice transcription, mixed-message text and quoted text. Assessments can read up to 30 recent stored callbacks from the same Thread. Quote text is evidence, not a stable parent ID or a grant of authority. |
| Ticket / Assignment | Created and resumed by the existing engine, with the same worker and permission configuration. |
| Outbox | A policy-approved acknowledgement can use the native callback reply if it is still fresh; callback request IDs are kept only in bounded process memory. Later replies use proactive Markdown, subject to WeCom’s push window and permissions. It is sent as UTF-8-safe chunks of at most 4,096 bytes; acknowledged chunks are stored and skipped on retry. The Channel still checks the current bot and allowed chat before it sends. |

## Limits

- This is a live callback integration. The Bot SDK does not provide conversation-history backfill, message permalinks or a stable quote relationship; the cached window is not a substitute for history. Messages not delivered while offline are not recoverable by this Source.
- The panel exposes receipt and routing state. Images in recent callbacks can be read during assessment when the model supports image input. Signed media URLs and keys are kept only in short-lived bounded memory, not in the database. Downloads allow only recognized WeCom media hosts, disallow redirects and enforce a byte limit. Files and videos produce type markers only; their bytes are not downloaded or stored. Template card actions, progressive model streaming, file delivery and bot roster synchronization are not mapped to the SuperAgent text Channel. Do not treat an arbitrary card callback as approval or as a chat message.
- The public proactive-message contract does not promise application idempotency keys. If WeCom accepted a chunk but the acknowledgement or local state write was lost, retry might duplicate that chunk. Successfully recorded chunks are not resent.
- The bot may send to a configured group, visible to its members. Use DMs for private work. The test suite mocks the WeCom transport; verify live delivery and permissions using a separate test Bot before deployment.
