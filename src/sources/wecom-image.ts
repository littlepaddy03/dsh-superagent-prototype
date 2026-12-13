/** Reads a live WeCom image through the assessment attachment boundary, without persisting signed media URLs. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { decryptFile } from '@wecom/aibot-node-sdk'

export interface WeComImage { key: string; url: string; aesKey: string }
export const wecomImageKeys = (text: string): string[] =>
  [...new Set([...text.matchAll(/\[WeCom image: (wcimg_[0-9a-f]{32})\]/g)].map(match => match[1]!))]

export function wecomImageUrl(value: string): URL {
  const url = new URL(value)
  // WeCom uses its own media hosts and dedicated AI Bot COS buckets. Never follow redirects or accept arbitrary COS buckets.
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !(host === 'work.weixin.qq.com' || host.endsWith('.work.weixin.qq.com')
      || /^ww-aibot-img-\d+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(host)))
    throw new Error('The WeCom image host is not supported')
  return url
}

function mediaType(data: Buffer): ImageMediaType | undefined {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
}

/** Stream encrypted bytes with a strict size bound; no URL, crypto key, or error response enters the model context. */
async function downloadImage(image: WeComImage, cap: number, signal: AbortSignal): Promise<Buffer> {
  let response: Response
  try { response = await fetch(wecomImageUrl(image.url), { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) }) }
  catch { throw new Error('The WeCom image could not be downloaded') }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('WeCom returned no image body')
  try {
    const size = Number(response.headers.get('content-length'))
    if (!response.ok || (Number.isFinite(size) && size > cap + 32)) throw new Error('The WeCom image is unavailable or too large')
    const chunks: Uint8Array[] = []
    let count = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      count += next.value.byteLength
      if (count > cap + 32) throw new Error('The WeCom image exceeds the byte limit')
      chunks.push(next.value)
    }
    return decryptFile(Buffer.concat(chunks), image.aesKey)
  } catch {
    throw new Error('The WeCom image could not be read within the download limit')
  } finally { await reader.cancel().catch(() => {}) }
}

export async function readWeComImage(agent: Agent, image: WeComImage, messageId: string, signal: AbortSignal) {
  const attachments = agent.ctx.get('attachments')
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')
  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider, model = route?.model ?? agent.options.model
  const llm = agent.ctx.get('llm')
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
  if (!(await llm.resolveModelInfo(provider, model, signal)).inputModalities?.includes('image')) throw new Error('The current model does not accept images')
  signal.throwIfAborted()
  const cap = Math.min(8 * 1024 * 1024, attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
  const data = await downloadImage(image, cap, signal)
  const type = mediaType(data)
  if (!type || data.byteLength > cap) throw new Error('WeCom image format or size is not supported')
  signal.throwIfAborted()
  return { source_message_id: messageId, image_key: image.key,
    image: await attachments.saveImage({ data, mediaType: type, name: `${image.key}.${type.split('/')[1]}` }) }
}
