/** Converts authenticated WeCom AI Bot message callbacks into Source-native Triggers. */
import { z } from 'zod'
import { key, threadKey, type Trigger } from '../core/index.ts'
import type { WeComImage } from './wecom-image.ts'

export const SOURCE = 'wecom'
const identifier = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/)
const content = z.object({ content: z.string().max(65536) })
const imagePayload = z.object({ url: z.string().max(8192), aeskey: z.string().regex(/^[A-Za-z0-9+/]{43}=?$/) })
const textPayload = {
  msgtype: z.string().max(64),
  text: content.optional(),
  voice: content.optional(),
  image: z.unknown().optional(),
  mixed: z.object({ msg_item: z.array(z.object({ msgtype: z.string(), text: content.optional(), image: z.unknown().optional() })).max(50) }).optional(),
}
const MessageSchema = z.object({
  ...textPayload, msgid: identifier, aibotid: identifier, chatid: identifier.optional(),
  chattype: z.enum(['single', 'group']), from: z.object({ userid: identifier }),
  create_time: z.number().int().positive().max(8_640_000_000_000_000).optional(),
  quote: z.object(textPayload).optional(),
})
function messageText(message: z.infer<z.ZodObject<typeof textPayload>>, image: (value: unknown) => string): string | undefined {
  switch (message.msgtype) {
    case 'text': return message.text?.content
    case 'voice': return message.voice?.content
    case 'mixed': return message.mixed?.msg_item.map(item => item.msgtype === 'text' ? item.text?.content ?? '' : item.msgtype === 'image' ? image(item.image) : '').filter(Boolean).join('\n')
    case 'image': return image(message.image)
    case 'file': case 'video': return `[WeCom ${message.msgtype}: binary content not imported]`
  }
}

export function wecomTrigger(input: unknown, botId: string, at: string,
  images?: (triggerId: string, image: WeComImage) => void): Trigger | undefined {
  const message = MessageSchema.safeParse(input)
  if (!message.success) return
  const event = message.data
  const sender = event.from.userid
  if (event.aibotid !== botId || sender === botId) return
  const direct = event.chattype === 'single'
  // WeCom sends to a userid in a DM and a chatid in a group.
  const peer = direct ? sender : event.chatid
  if (!peer) return
  const triggerId = key(SOURCE, botId, event.msgid)
  let index = 0
  const image = (value: unknown): string => {
    const parsed = imagePayload.safeParse(value)
    if (!images || !parsed.success || index >= 10) return '[WeCom image]'
    const imageKey = `wcimg_${key(triggerId, String(index++))}`
    images(triggerId, { key: imageKey, url: parsed.data.url, aesKey: parsed.data.aeskey })
    return `[WeCom image: ${imageKey}]`
  }
  const text = messageText(event, image)?.trim()
  if (!text) return
  const quoted = event.quote && messageText(event.quote, image)?.trim()
  // No native topic ID or quoted message ID in the Bot contract. Isolate group follow-ups by sender.
  const thread = { source: SOURCE, id: key(botId, event.chattype, peer, sender) }
  const timestamp = event.create_time
  return {
    id: triggerId, source: SOURCE, threads: [thread],
    actor: { source: SOURCE, id: sender }, human: true, addressed: direct ? 'direct' : 'mention',
    at: timestamp === undefined ? at : new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp).toISOString(),
    text: quoted ? `${text}\n\n[WeCom quoted content]\n${quoted}` : text,
    channel: { source: SOURCE, thread: threadKey(thread), address: { botId, peer, direct: String(direct), messageId: event.msgid } },
    meta: { botId, peer, direct, messageId: event.msgid, messageType: event.msgtype },
  }
}
