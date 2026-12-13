import { createCipheriv } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { OutboundMessage } from '../src/core/index.ts'
import { readWeComImage, wecomImageKeys, wecomImageUrl, type WeComImage } from '../src/sources/wecom-image.ts'
import { wecomMarkdown } from '../src/sources/wecom-channel.ts'
import { wecomTrigger } from '../src/sources/wecom-trigger.ts'
import { apply } from '../src/sources/wecom.ts'
import { startRuntime } from './fixtures/host.ts'

const sdk = vi.hoisted(() => ({ clients: [] as Array<EventEmitter & {
  connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; replyStream: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn>
}> }))
vi.mock('@wecom/aibot-node-sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@wecom/aibot-node-sdk')>(),
  WSClient: class extends EventEmitter {
    constructor() { super(); sdk.clients.push(this) }
    connect = vi.fn(() => this)
    disconnect = vi.fn(() => this)
    replyStream = vi.fn(async () => ({ errcode: 0 }))
    sendMessage = vi.fn(async (_peer: string, _body: unknown) => ({ errcode: 0 }))
  },
}))

const at = '2026-12-13T00:00:00.000Z'
const event = (extra: Record<string, unknown> = {}) => ({
  msgid: 'msg1', aibotid: 'bot1', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: 'Review this change' }, ...extra,
})
const trigger = (extra: Record<string, unknown> = {}) => wecomTrigger(event(extra), 'bot1', at)!
afterEach(() => { sdk.clients.length = 0; vi.unstubAllEnvs(); vi.unstubAllGlobals() })

it('derives stable per-bot Trigger IDs and per-sender group Threads without trusting quote IDs or callback URLs', () => {
  const direct = trigger({ chatid: 'not-a-push-recipient', response_url: 'https://wecom.example/private' })
  expect(direct).toMatchObject({ addressed: 'direct', actor: { source: 'wecom', id: 'alice' }, channel: { address: { botId: 'bot1', peer: 'alice', direct: 'true' } } })
  expect(JSON.stringify(direct)).not.toContain('wecom.example')
  expect(direct.id).toBe(trigger().id)
  const group = { chattype: 'group', chatid: 'group1' }
  const groupTrigger = trigger(group)
  expect(groupTrigger).toMatchObject({ addressed: 'mention', channel: { address: { botId: 'bot1', peer: 'group1', direct: 'false' } } })
  expect(groupTrigger.threads).toEqual(trigger({ ...group, msgid: 'msg2' }).threads)
  expect(groupTrigger.threads).not.toEqual(trigger({ ...group, from: { userid: 'bob' } }).threads)
  expect(groupTrigger.threads).not.toEqual(direct.threads)
  expect(wecomTrigger(event({ aibotid: 'bot2' }), 'bot1', at)).toBeUndefined()
  expect(wecomTrigger(event({ aibotid: 'bot2' }), 'bot2', at)!.id).not.toBe(direct.id)
  expect(wecomTrigger(event({ from: { userid: 'bot1' } }), 'bot1', at)).toBeUndefined()
  expect(wecomTrigger(event({ chattype: 'group' }), 'bot1', at)).toBeUndefined()
})

it('keeps readable text and voice transcript, and never stores attachment keys from callbacks', () => {
  const mixed = trigger({ msgtype: 'mixed', mixed: { msg_item: [
    { msgtype: 'text', text: { content: 'Report' } },
    { msgtype: 'image', image: { url: 'https://example.org/signed', aeskey: 'secret' } },
  ] }, quote: { msgtype: 'voice', voice: { content: 'prior transcript' }, msgid: 'untrusted' } })
  expect(mixed.text).toBe('Report\n[WeCom image]\n\n[WeCom quoted content]\nprior transcript')
  expect(JSON.stringify(mixed)).not.toMatch(/aeskey|example.org|untrusted/)
  expect(trigger({ msgtype: 'file' }).text).toContain('binary content not imported')
  expect(wecomTrigger(event({ msgtype: 'event' }), 'bot1', at)).toBeUndefined()
})

it('splits Unicode by byte size, preserving all text', () => {
  const text = '中文🙂test\n'.repeat(900)
  const parts = wecomMarkdown(text)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.every(part => Buffer.byteLength(part) <= 4096 && !part.includes('\uFFFD'))).toBe(true)
  expect(parts.join('')).toBe(text)
})

it('routes SDK callbacks through the real Engine, Policy and Outbox; resumes acknowledged chunks and rejects stale channels', async () => {
  vi.stubEnv('DSH_SUPERAGENT_WECOM_BOT_ID', 'bot1')
  vi.stubEnv('DSH_SUPERAGENT_WECOM_BOT_SECRET', 'test-only')
  const h = await startRuntime()
  const cleanup: (() => unknown)[] = []
  try {
    const configured = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...configured,
      sources: { ...configured.sources, wecom: { enabled: true, config: { directMessages: true, chats: [{ chatId: 'group1' }] } } },
      policy: { ...configured.policy, sources: { ...configured.policy.sources, wecom: { allowed: [{ id: 'alice' }], admission: {} } } },
    })
    apply({ orchestrator: h.runtime, effect: (effect: () => () => unknown) => { cleanup.push(effect()) } } as unknown as Context)
    await vi.waitFor(() => expect(sdk.clients[0]?.connect).toHaveBeenCalledTimes(1))
    const client = sdk.clients[0]!
    client.emit('authenticated')
    const allowed = event(), replay = { ...allowed }, unlisted = event({ msgid: 'msg2', from: { userid: 'bob' } })
    const wrongGroup = event({ msgid: 'msg3', chattype: 'group', chatid: 'other' })
    for (const body of [allowed, replay, unlisted, wrongGroup]) client.emit('message', { body, headers: { req_id: `callback-${body.msgid}` } })
    await vi.waitFor(() => expect(h.runtime.store.triggers.get(trigger(wrongGroup).id)).toBeDefined())
    await h.runtime.idle()
    expect(h.candidates()).toContain(trigger(allowed).id)
    expect(h.candidates().filter(id => id === trigger(allowed).id)).toHaveLength(1)
    expect(h.candidates()).not.toContain(trigger(unlisted).id)
    expect(h.candidates()).not.toContain(trigger(wrongGroup).id)

    const { ticket } = await h.acceptedTicket(trigger(allowed))
    await h.runtime.sendReplies()
    expect(ticket.channels[0]?.source).toBe('wecom')
    expect(client.replyStream).toHaveBeenCalledWith({ headers: { req_id: 'callback-msg1' } }, expect.any(String), '收到，修复回归。', true)
    expect(client.replyStream).toHaveBeenCalledTimes(1)

    const text = '中'.repeat(2000)
    const message: OutboundMessage = { id: 'chunked', kind: 'reply', channel: trigger().channel!, text }
    const first = { msgtype: 'markdown', markdown: { content: wecomMarkdown(text)[0] } }
    const second = { msgtype: 'markdown', markdown: { content: wecomMarkdown(text)[1] } }
    client.sendMessage.mockClear().mockResolvedValueOnce({ errcode: 0 }).mockRejectedValueOnce(new Error('disconnected'))
    await expect(h.runtime.sources.send(message, h.runtime.commands)).rejects.toThrow('disconnected')
    await expect(h.runtime.sources.send(message, h.runtime.commands)).resolves.toBe('sent')
    expect(client.sendMessage.mock.calls).toEqual([['alice', first], ['alice', second], ['alice', second]])
    expect(h.runtime.sources.channelAllowed({ ...message.channel, address: { ...message.channel.address, botId: 'old' } })).toBe(false)
    client.emit('disconnected')
    await expect(h.runtime.sources.send(message, h.runtime.commands)).rejects.toThrow('not authenticated')
  } finally {
    for (const dispose of cleanup.reverse()) await dispose()
    await h.stop()
  }
})

it('attaches images via the existing assessment service without publishing signed URLs or following redirects', async () => {
  const secret = Buffer.alloc(32, 7)
  const image = Buffer.from('89504e470d0a1a0a', 'hex')
  const padded = Buffer.concat([image, Buffer.alloc(32 - image.length, 32 - image.length)])
  const cipher = createCipheriv('aes-256-cbc', secret, secret.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()])
  const url = 'https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com/test?secret=signature'
  const refs: WeComImage[] = []
  const record = wecomTrigger(event({ msgtype: 'image', image: { url, aeskey: secret.toString('base64') } }), 'bot1', at, (_id, ref) => refs.push(ref))!
  expect(wecomImageKeys(record.text)).toEqual([refs[0]!.key])
  expect(JSON.stringify(record)).not.toMatch(/signature|aeskey/)
  expect(() => wecomImageUrl('https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com.evil.test/p')).toThrow()
  expect(() => wecomImageUrl('http://work.weixin.qq.com/p')).toThrow()
  const fetch = vi.fn(async () => new Response(new Uint8Array(encrypted)))
  vi.stubGlobal('fetch', fetch)
  const saveImage = vi.fn(async () => ({ id: 'attachment-id' }))
  const agent = { options: { provider: 'fixture', model: 'model' }, session: { requestHeader: () => undefined },
    ctx: { get: (name: string) => name === 'attachments' ? { saveImage, imageLimits: { maxImageBytes: 4096, maxMessageImageBytes: 4096 } }
      : { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } } } as unknown as Agent
  await expect(readWeComImage(agent, refs[0]!, 'msg1', new AbortController().signal)).resolves.toMatchObject({
    source_message_id: 'msg1', image: { id: 'attachment-id' },
  })
  expect(fetch).toHaveBeenCalledWith(new URL(url), expect.objectContaining({ redirect: 'error' }))
  expect(saveImage).toHaveBeenCalledWith(expect.objectContaining({ data: image, mediaType: 'image/png' }))
})
