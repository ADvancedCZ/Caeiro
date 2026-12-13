import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Entra, GraphError, httpError, parse, readConfig, request } from './auth.ts'

export { GraphError }
export type Message = {
  id: string, chat: string, author: string, authorId: string, body: string, time: number,
  modified: number, etag: string, deleted: boolean, fromSelf: boolean, system: boolean
}
export type SendResult =
  | {status: 'sent', id: string}
  | {status: 'retry', retryAfter: number, reason: string}
  | {status: 'unknown' | 'failed', reason: string}
export type Change = { chat: string, id: string, change: 'created' | 'updated' | 'deleted' }

const origin = 'https://graph.microsoft.com'
const base = origin + '/v1.0'
const supported = (kind: string) => ['oneOnOne', 'group'].includes(kind)
const ensureId = (id: string) => {
  if (!id || typeof id !== 'string' || id.length > 1024 || /[\/\\?#%'\s\x00-\x1f]/.test(id) || ['.','..'].includes(id))
    throw new GraphError('invalid_graph_id')
  return id
}
const pathId = (id: string) => encodeURIComponent(ensureId(id))
const chatPath = (chat: string) => '/chats/' + pathId(chat)
const messagePath = (chat: string) => chatPath(chat) + '/messages'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const date = (value: string) => {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw new GraphError('invalid_graph_timestamp')
  return ms
}

// Produce text, never trusted HTML. Mentions and quotes remain untrusted input.
function plain(html: string) {
  const named: Record<string,string> = { lt:'<', gt:'>', quot:'"', apos:"'", amp:'&', nbsp:' ' }
  return html.replace(/<br\b[^>]*>|<\/(?:div|p|li|blockquote|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^<>]*>/g,'')
    .replace(/&(lt|gt|quot|apos|amp|nbsp|#x[\da-f]+|#\d+);/gi, (all, name: string) => {
      if (name[0] !== '#') return named[name.toLowerCase()] ?? all
      const hex = name[1].toLowerCase() === 'x'
      const n = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : all
    }).trim()
}

function message(raw: any, chat: string, owner: string): Message {
  if (raw?.chatId && raw.chatId !== chat) throw new GraphError('chat_mismatch')
  const id = ensureId(raw?.id)
  const time = date(raw.createdDateTime)
  const modified = Math.max(time, date(raw.lastModifiedDateTime ?? raw.createdDateTime),
    raw.deletedDateTime ? date(raw.deletedDateTime) : 0)
  const user = raw.from?.user
  const authorId = typeof user?.id === 'string' ? user.id.toLowerCase() : ''
  const deleted = !!raw.deletedDateTime
  const body = !deleted && typeof raw.body?.content === 'string' ? raw.body.content : ''
  const system = raw.messageType !== 'message' || !!raw.from?.application || !authorId ||
    (user?.userIdentityType != null && user.userIdentityType !== 'aadUser')
  return {
    id, chat, time, modified, deleted, system, authorId, fromSelf: authorId === owner,
    author: typeof user?.displayName === 'string' ? user.displayName : '',
    body: raw.body?.contentType === 'html' ? plain(body) : body,
    etag: String(raw.etag ?? raw['@odata.etag'] ?? sha(JSON.stringify([modified,deleted,body])))
  }
}

type Sub = { id:string, chat:string, expiresAt:number }
const lifetime = 48 * 60 * 60 * 1000

export function createGraph(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch) {
  const config = readConfig(env)
  if (!config) return null
  return new Graph(config, env.CAEIRO_WEBHOOK_URL, fetcher)
}

export class Graph {
  #auth: Entra
  #fetcher: typeof fetch
  #hook?: string
  #subKey: Buffer
  #known = new Map<string,Sub>()
  #allow = new Set<string>()
  #rehydrate = true
  #renew = new Set<string>()

  constructor(config: NonNullable<ReturnType<typeof readConfig>>, hook: string | undefined, fetcher: typeof fetch) {
    this.#auth = new Entra(config, fetcher)
    this.#fetcher = fetcher
    if (hook) {
      const url = new URL(hook)
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search)
        throw new GraphError('invalid_webhook')
      this.#hook = url.href
    }
    this.#subKey = createHmac('sha256', config.secret)
      .update(JSON.stringify(['caeiro-webhook-v1',config.tenant,config.client,config.owner,this.#hook])).digest()
  }
  login(send = false) { return this.#auth.login(send) }
  callback(code: string, state: string) { return this.#auth.callback(code,state) }
  verifySso(token: string) { return this.#auth.verifySso(token) }
  status() { return this.#auth.status() }
  async logout() {
    try {
      if (this.#auth.status().connected && this.#hook) await this.subscriptions([])
    } finally {
      this.#auth.clear()
      this.#known.clear()
      this.#allow.clear()
      this.#renew.clear()
      this.#rehydrate = true
    }
  }

  async #call(url: string, method = 'GET', body?: object, send = false) {
    const token = await this.#auth.access(send)
    const response = await request(this.#fetcher, url, { method, headers: {
      'authorization':'Bearer '+ token, 'accept':'application/json',
      ...(body ? { 'content-type':'application/json' } : {})
    }, body: body ? JSON.stringify(body) : undefined })
    if (response.status === 401) this.#auth.expire(token)
    if (!response.ok) throw httpError(response)
    return response
  }

  // Never send the token to a nextLink on a different origin, version, or chat.
  async #pages(path: string): Promise<any[]> {
    const first = new URL(base + path)
    const allowed = new Set([decodeURIComponent(first.pathname)])
    if (path.startsWith('/me/chats')) allowed.add('/v1.0/users/' + this.status().owner + '/chats')
    let next: string | undefined = first.href
    const seen = new Set<string>()
    const all: any[] = []
    while (next) {
      const url = new URL(next)
      if (url.origin !== origin || url.username || url.password || url.hash ||
          !allowed.has(decodeURIComponent(url.pathname))) throw new GraphError('invalid_next_link')
      if (seen.has(url.href) || seen.size >= 1000) throw new GraphError('pagination_incomplete')
      seen.add(url.href)
      const page = await parse(await this.#call(url.href))
      if (!Array.isArray(page?.value)) throw new GraphError('invalid_page')
      all.push(...page.value)
      next = page['@odata.nextLink']
      if (next != null && (typeof next !== 'string' || !next)) throw new GraphError('invalid_next_link')
    }
    return all
  }

  async chats() {
    // Expanded members are only a naming hint, never proof of current audience.
    const chats = await this.#pages('/me/chats?$top=50&$expand=members')
    return chats.filter(c => supported(c.chatType)).map(c => {
      const names = (Array.isArray(c.members) ? c.members : [])
        .filter((member:any) => typeof member?.userId === 'string' &&
          member.userId.toLowerCase() !== this.status().owner && typeof member.displayName === 'string')
        .slice(0,3).map((member:any) => member.displayName).join('、')
      const prefix = c.chatType === 'oneOnOne' ? '私聊 ' : '群聊 '
      const label = typeof c.topic === 'string' && c.topic.trim() ? c.topic.trim() : prefix + (names || c.id)
      return { id: ensureId(c.id), name:[...label].slice(0,100).join(''), kind:c.chatType as 'oneOnOne' | 'group' }
    })
  }

  async members(chat: string) {
    const meta = await parse(await this.#call(base + chatPath(chat)))
    if (meta?.id !== chat || !supported(meta.chatType)) throw new GraphError('unsupported_chat')
    const { owner, tenant } = this.status()
    const entries = await this.#pages(chatPath(chat) + '/members')
    const members = entries.map(r => ({
      id:typeof r?.userId === 'string' ? r.userId.toLowerCase() : '',
      tenant:typeof r?.tenantId === 'string' ? r.tenantId.toLowerCase() : '',
      type:r?.['@odata.type'], roles:Array.isArray(r?.roles) ? r.roles.map(String).sort() : ['unknown'],
      history:r?.visibleHistoryStartDateTime ?? null
    })).sort((a,b) => a.id.localeCompare(b.id))
    const ids = members.map(m => m.id)
    const internal = (!meta.tenantId || meta.tenantId.toLowerCase() === tenant) && ids.includes(owner) &&
      ids.length >= 2 && (meta.chatType !== 'oneOnOne' || ids.length === 2) && new Set(ids).size === ids.length &&
      members.every(m => m.id && m.tenant === tenant && m.type === '#microsoft.graph.aadUserConversationMember' &&
        m.roles.every((role:string) => ['owner','member'].includes(role.toLowerCase())))
    return { fingerprint:sha(JSON.stringify([tenant,chat,meta.chatType,members])), internal, ids }
  }

  async poll(chat: string, sinceMs: number) {
    const watermark = Date.now()
    if (!Number.isSafeInteger(sinceMs) || sinceMs < 0 || sinceMs > watermark) throw new GraphError('invalid_watermark')
    const query = new URLSearchParams({ '$top':'50', '$orderby':'lastModifiedDateTime desc',
      '$filter':'lastModifiedDateTime gt ' + new Date(sinceMs).toISOString() })
    const rows = await this.#pages(messagePath(chat) + '?' + query)
    const unique = new Map<string, Message>()
    for (const raw of rows) {
      const current = message(raw,chat,this.status().owner)
      if (current.modified <= sinceMs) continue
      const previous = unique.get(current.id)
      if (!previous || current.modified > previous.modified) unique.set(current.id,current)
      else if (current.modified === previous.modified && current.etag !== previous.etag)
        unique.set(current.id,await this.get(chat,current.id))
    }
    const messages = [...unique.values()].sort((a,b) => a.modified-b.modified || a.id.localeCompare(b.id))
    return { messages, watermark }
  }

  async get(chat: string, id: string) {
    const raw = await parse(await this.#call(base + messagePath(chat) + '/' + pathId(id)))
    const item = message(raw,chat,this.status().owner)
    if (item.id !== id) throw new GraphError('message_mismatch')
    return item
  }

  async send(chat: string, text: string): Promise<SendResult> {
    if (!text?.trim() || Buffer.byteLength(text) > 24000) return { status:'failed',reason:'invalid_body' }
    try {
      const response = await this.#call(base + messagePath(chat), 'POST',
        {body:{ contentType:'text', content:text }}, true)
      const item = await parse(response)
      if (response.status === 201 && typeof item?.id === 'string' && item.id &&
          (!item.chatId || item.chatId === chat)) return { status:'sent', id:item.id }
      return { status:'unknown', reason:'invalid_receipt' }
    } catch (e) {
      if (e instanceof GraphError) {
        if (e.status === 429) return {status:'retry',retryAfter:e.retryAfter,reason:e.code}
        if (e.status >= 400 && e.status < 500 && e.status !== 408) return {status:'failed',reason:e.code}
      }
      return { status:'unknown',reason:'delivery_unconfirmed' }
    }
  }

  // Bind the unpredictable secret to one chat and app context. This also allows
  // matching an existing subscription after restart without storing clientState.
  #state(chat: string) { return createHmac('sha256',this.#subKey).update(chat).digest('base64url') }

  async #subRequest(path: string, method: string, body?: object) {
    try { return await this.#call(base + '/subscriptions' + path, method, body) }
    catch (err) {
      if (err instanceof GraphError && err.status === 404 && path) return null
      this.#rehydrate = true
      throw err
    }
  }

  async subscriptions(activeChatIds: string[]) {
    if (!this.#hook) return []
    this.#allow = new Set(activeChatIds.map(ensureId))
    if (this.#rehydrate) {
      const remote = await this.#pages('/subscriptions')
      this.#known.clear()
      for (const row of remote) {
        if (row?.notificationUrl !== this.#hook || row.lifecycleNotificationUrl !== this.#hook) continue
        const match = /^\/?chats\/([^/]+)\/messages$/.exec(row.resource)
        if (!match) continue
        const chat = ensureId(decodeURIComponent(match[1]))
        this.#known.set(chat,{ chat, id:ensureId(row.id), expiresAt:date(row.expirationDateTime) })
      }
      this.#rehydrate = false
    }
    for (const [chat,sub] of this.#known) {
      if (!this.#allow.has(chat)) {
        await this.#subRequest('/'+pathId(sub.id),'DELETE')
        this.#known.delete(chat)
        this.#renew.delete(chat)
      }
    }
    for (const chat of this.#allow) {
      const now = Date.now()
      const prior = this.#known.get(chat)
      const expirationDateTime = new Date(now + lifetime).toISOString()
      if (prior && prior.expiresAt > now && !this.#renew.has(chat) && prior.expiresAt > now + lifetime/4) continue
      let response: Response | null = null
      if (prior && prior.expiresAt > now)
        response = await this.#subRequest('/'+pathId(prior.id),'PATCH',{ expirationDateTime })
      response ??= await this.#subRequest('', 'POST', {
        changeType:'created,updated,deleted', resource:'/chats/'+chat+'/messages',
        includeResourceData:false, notificationUrl:this.#hook, lifecycleNotificationUrl:this.#hook,
        expirationDateTime, clientState:this.#state(chat)
      })
      if (!response) throw new GraphError('subscription_failed')
      const data = await parse(response)
      this.#known.set(chat,{chat,id:ensureId(data.id),expiresAt:date(data.expirationDateTime)})
      this.#renew.delete(chat)
    }
    return [...this.#known.values()].map(({chat,expiresAt}) => ({chat,expiresAt}))
  }

  // A valid hook is only a hint to run the normal, authorized poll. Never fetch
  // notification URLs or trust sender, message body, or remote delivery claims.
  notify(payload: unknown, changes?: Change[]): string[] {
    if (!this.#hook || !this.status().connected) return []
    const notifications = (payload as any)?.value
    if (!Array.isArray(notifications)) return []
    const chats = new Set<string>()
    for (const n of notifications) {
      if (n?.tenantId !== this.status().tenant || typeof n?.clientState !== 'string') continue
      const sub = [...this.#known.values()].find(s => s.id === n.subscriptionId)
      if (!sub || !this.#allow.has(sub.chat) || sub.expiresAt <= Date.now()) continue
      const expected = Buffer.from(this.#state(sub.chat))
      const actual = Buffer.from(n.clientState)
      if (actual.length !== expected.length || !timingSafeEqual(actual,expected)) continue
      if (n.lifecycleEvent === 'subscriptionRemoved') this.#known.delete(sub.chat)
      else if (n.lifecycleEvent === 'reauthorizationRequired') this.#renew.add(sub.chat)
      else {
        if (!['created','updated','deleted'].includes(n.changeType) || typeof n.resource !== 'string') continue
        const resource = n.resource.replace(/^\//,'')
        const safe = resource.match(/^chats\/([^/]+)\/messages\/([^/]+)$/) ??
          resource.match(/^chats\('([^']+)'\)\/messages\('([^']+)'\)$/)
        if (!safe || safe[1] !== sub.chat || (n.resourceData?.id && n.resourceData.id !== safe[2])) continue
        try { ensureId(safe[2]) } catch { continue }
        changes?.push({chat:sub.chat,id:safe[2],change:n.changeType})
      }
      chats.add(sub.chat)
    }
    return [...chats]
  }
}
