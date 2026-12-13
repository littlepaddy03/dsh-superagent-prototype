/** Text delivery through the same bot connection used for ingress. */
import type { WSClient, WsFrame } from '@wecom/aibot-node-sdk'
import type { OutboundMessage } from '../core/index.ts'

const MARKDOWN_BYTES = 4096

/** Split by UTF-8 bytes, preferring a line boundary near the limit and never cutting a code point. */
export function wecomMarkdown(text: string, limit = MARKDOWN_BYTES): string[] {
  const parts: string[] = []
  let body = '', bytes = 0, line = 0, lineBytes = 0
  for (const point of text) {
    const size = Buffer.byteLength(point)
    if (bytes + size > limit) {
      if (lineBytes >= limit / 2) {
        parts.push(body.slice(0, line))
        body = body.slice(line); bytes -= lineBytes
      } else { parts.push(body); body = ''; bytes = 0 }
      line = lineBytes = 0
    }
    body += point
    bytes += size
    if (point === '\n') { line = body.length; lineBytes = bytes }
  }
  if (body) parts.push(body)
  return parts
}

export async function sendWeCom(client: Pick<WSClient, 'sendMessage'>, message: OutboundMessage, sent: number, ack: (count: number) => void, reply?: (content: string) => Promise<WsFrame>): Promise<'sent'> {
  const peer = message.channel.address.peer
  if (!peer) throw new Error('Missing WeCom conversation')
  for (const [index, content] of wecomMarkdown(message.text).entries()) {
    if (index < sent) continue
    const result = index === 0 && reply ? await reply(content)
      : await client.sendMessage(peer, { msgtype: 'markdown', markdown: { content } })
    if (result.errcode) throw new Error(`WeCom message rejected (code ${result.errcode})`)
    ack(index + 1)
  }
  return 'sent'
}
