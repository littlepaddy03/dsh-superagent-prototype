/** WeCom Source kind, generated settings fields, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { WSClient, type WsFrame } from '@wecom/aibot-node-sdk'
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { family } from '../kv.ts'
import { sendWeCom } from './wecom-channel.ts'
import { readWeComImage, wecomImageKeys, type WeComImage } from './wecom-image.ts'
import { SOURCE, wecomTrigger } from './wecom-trigger.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

const id = z.string().trim().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/)
const WeComConfigSchema = z.object({
  directMessages: z.boolean().default(false),
  chats: z.array(z.object({ chatId: id, name: z.string().trim().max(60).optional() }).strict())
    .refine(chats => new Set(chats.map(chat => chat.chatId)).size === chats.length, 'Duplicate WeCom chat IDs').default([]),
}).strict()
export type WeComConfig = z.infer<typeof WeComConfigSchema>
const sentParts = family<number>('wecom-delivery:')
const recent = family<string[]>('wecom-recent:')
const CALLBACK_TTL_MS = 4000
const MAX_CALLBACKS = 256
const IMAGE_TTL_MS = 4 * 60_000
type Delivery = { client: Pick<WSClient, 'sendMessage'>; reply?: (content: string) => Promise<WsFrame> }
const addressedOnly = { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false }

export function wecomKind(botId: string, host: () => SourceContext, connection: (message: OutboundMessage, sent: number) => Delivery | undefined,
  imageOf: (key: string) => { thread: string; messageId: string; image: WeComImage } | undefined): SourceKind<WeComConfig> {
  return {
    kind: SOURCE, title: { zh: '企业微信', en: 'WeCom' },
    description: { zh: '接收企微智能机器人的私聊和指定群中的 @ 消息。', en: 'Receives direct messages and mentions of the AI bot in configured groups.' },
    schema: WeComConfigSchema,
    fields: [
      { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
      { key: 'chats', type: 'rows', label: { zh: '接收的群（仅 @）', en: 'Groups (@ only)' }, columns: [
        { key: 'chatId', type: 'text', label: { zh: '群 chatid', en: 'Group chatid' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
      ] },
    ],
    health: [SOURCE],
    scope({ meta }, config) {
      if (!botId || meta.botId !== botId) return { listened: false, reason: 'wecom_bot_changed' }
      if (meta.direct === true) return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_not_allowed' }
      const chat = config.chats.find(entry => entry.chatId === meta.peer)
      return chat ? { listened: true, observed: false, row: chat.chatId } : { listened: false, reason: 'chat_not_allowed' }
    },
    channel: {
      allowed(address, config) {
        return !!botId && address.botId === botId && !!address.peer
          && (address.direct === 'true' ? config.directMessages : address.direct === 'false' && config.chats.some(chat => chat.chatId === address.peer))
      },
      async send(_context, message) {
        const state = host().state
        const key = sentParts(message.id)
        const sent = state.get(key) ?? 0
        const delivery = connection(message, sent)
        if (!delivery) throw new Error('The WeCom bot is not authenticated')
        return sendWeCom(delivery.client, message, sent, count => state.set(key, count), delivery.reply)
      },
      link: address => ({ url: '', label: { zh: `企微会话 ${address.peer ?? ''}`, en: `WeCom conversation ${address.peer ?? ''}` } }),
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.messageId ?? ''),
      images: wecomImageKeys,
      async image(agent, _commands, trigger, message, key, _stateDir, signal) {
        const entry = imageOf(key)
        const config = host().config<WeComConfig>(SOURCE)
        if (!entry || !config || !trigger.channel || entry.thread !== trigger.channel.thread || entry.messageId !== message.id
          || (trigger.meta.direct === true ? !config.directMessages : !config.chats.some(chat => chat.chatId === trigger.meta.peer))
          || !wecomImageKeys(message.text).includes(key)) throw new Error('This WeCom image has expired or is outside the current conversation')
        return readWeComImage(agent, entry.image, message.id, signal)
      },
      async read(_commands, trigger, part) {
        const context = host()
        const thread = trigger.channel?.thread
        const ids = [...new Set([...(thread ? context.state.get(recent(thread)) ?? [] : []), trigger.id])]
        const records = ids.map(id => id === trigger.id ? trigger : context.triggers.get(id))
        const messages = part === 'parent' ? [] : records
          .filter((item): item is NonNullable<typeof item> => !!item && item.at <= trigger.at)
          .sort((a, b) => a.at.localeCompare(b.at))
          .map(item => ({ id: String(item.meta.messageId), from: item.actor.id, at: item.at, text: item.text }))
        // The oldest cached message is not a platform topic root.
        const visible = part === 'root' ? [] : messages
        return { messages: visible, body: { messages: visible }, status: 'wecom_cached_callbacks_only' }
      },
    },
    policy: {
      schema: z.object({ allowed: z.array(z.object({ id, name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id.toLowerCase())).size === users.length, 'Duplicate WeCom user IDs').default([]) }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的企微用户', en: 'WeCom users who may originate work' }, columns: [
        { key: 'id', type: 'text', label: { zh: 'userid', en: 'userid' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
      ] }],
      unnamed: { person: { zh: '企微用户', en: 'WeCom user' }, bot: { zh: '企微机器人', en: 'WeCom bot' } },
      explicit: { zh: '名单内的人私聊或在指定群 @ 机器人时可发起工单。', en: 'Allowlisted users can originate work by sending a DM or mentioning the bot in a configured group.' },
      rows(stored) {
        const config = WeComConfigSchema.parse(stored)
        return [
          ...config.chats.map(chat => ({ id: chat.chatId, label: chat.name || chat.chatId, note: { zh: '仅 @', en: '@ only' }, cells: addressedOnly })),
          { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: { zh: '仅名单内用户', en: 'Allowlisted users only' }, cells: addressedOnly },
        ]
      },
    },
  }
}

export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  const botId = process.env.DSH_SUPERAGENT_WECOM_BOT_ID?.trim() ?? ''
  const secret = process.env.DSH_SUPERAGENT_WECOM_BOT_SECRET?.trim() ?? ''
  let host: SourceContext
  let client: WSClient | undefined
  let active = false
  let closing = false
  let inFlight = Promise.resolve()
  const images = new Map<string, { until: number; thread: string; messageId: string; image: WeComImage }>()
  const callbacks = new Map<string, { reqId: string; until: number }>()
  const kind = wecomKind(botId, () => host, (message, sent) => {
    const connected = active ? client : undefined
    if (!connected) return
    // Prefer a native reply for an approved ACK while its callback is fresh. Delayed work must use a stable push address.
    const { messageId } = message.channel.address
    const callback = !sent && message.kind === 'acknowledgement' && messageId ? callbacks.get(messageId) : undefined
    if (!callback || callback.until <= Date.now() || !messageId) return { client: connected }
    callbacks.delete(messageId)
    return { client: connected, reply: content => connected.replyStream({ headers: { req_id: callback.reqId } }, message.id, content, true) }
  }, key => {
    const entry = images.get(key)
    return entry && entry.until > Date.now() ? entry : undefined
  })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'wecom: source kind')
  ctx.effect(() => {
    host = sourceContext(ctx.orchestrator, kind)
    const report = (state: 'starting' | 'ready' | 'paused' | 'error', detail: string) => host.report(SOURCE, { state, detail })
    const disconnect = () => {
      active = false
      callbacks.clear()
      images.clear()
      const previous = client
      client = undefined
      previous?.disconnect()
      previous?.removeAllListeners()
    }
    const reconcile = () => {
      if (closing) return
      for (const [key, entry] of images) if (entry.until <= Date.now()) images.delete(key)
      const config = host.config<WeComConfig>(SOURCE)
      if (!config || (!config.directMessages && !config.chats.length)) {
        disconnect()
        report('paused', 'WeCom is off or has no configured conversations')
        return
      }
      if (!botId || !secret) {
        report('error', 'Set DSH_SUPERAGENT_WECOM_BOT_ID and DSH_SUPERAGENT_WECOM_BOT_SECRET on the host')
        return
      }
      if (!host.configured() || client) return
      report('starting', 'Connecting to WeCom')
      // Do not relay SDK errors verbatim: provider failures may include payloads or signed URLs.
      const next = client = new WSClient({ botId, secret, maxReconnectAttempts: -1, logger: { debug() {}, info() {}, warn() {}, error() {} } })
      next.on('authenticated', () => { if (client === next) { active = true; report('ready', 'WeCom bot connected') } })
      next.on('disconnected', () => {
        if (client === next) { active = false; callbacks.clear(); report('starting', 'WeCom disconnected; reconnecting') }
      })
      next.on('error', () => { if (client === next) report('error', 'WeCom connection failed; check bot credentials and network') })
      next.on('event.disconnected_event', () => {
        if (client === next) {
          active = false
          callbacks.clear()
          report('error', 'WeCom bot connection replaced; stop the other client and restart this Source')
        }
      })
      next.on('message', frame => {
        if (!active || client !== next) return
        const found: WeComImage[] = []
        const trigger = wecomTrigger(frame.body, botId, new Date().toISOString(), (_id, image) => found.push(image))
        if (!trigger) return
        const reqId = frame.headers?.req_id
        const until = Date.now() + CALLBACK_TTL_MS
        inFlight = inFlight.then(async () => {
          if (closing || client !== next) return
          const result = await host.receive(trigger)
          if (result !== 'stored' || !trigger.channel) return
          const messageId = trigger.channel.address.messageId
          if (messageId) for (const image of found) {
            if (images.size >= MAX_CALLBACKS) {
              const oldest = images.keys().next().value
              if (oldest !== undefined) images.delete(oldest)
            }
            images.set(image.key, { until: until - CALLBACK_TTL_MS + IMAGE_TTL_MS, thread: trigger.channel.thread, messageId, image })
          }
          if (messageId && typeof reqId === 'string' && reqId && Date.now() < until) {
            if (callbacks.size >= MAX_CALLBACKS) {
              const oldest = callbacks.keys().next().value
              if (oldest !== undefined) callbacks.delete(oldest)
            }
            callbacks.set(messageId, { reqId, until })
          }
          const key = recent(trigger.channel.thread)
          host.state.set(key, [...(host.state.get(key) ?? []), trigger.id].slice(-30))
        }).catch(() => report('error', 'Could not store a WeCom message'))
      })
      next.connect()
    }
    let timer: ReturnType<typeof setInterval> | undefined
    void host.ready.then(() => {
      if (closing) return
      reconcile()
      timer = setInterval(reconcile, 2000)
    }).catch(() => report('error', 'Could not start the WeCom Source'))
    return async () => { closing = true; clearInterval(timer); disconnect(); await inFlight }
  }, 'wecom: WebSocket')
}
