import { GraphError, type Graph, type Change } from './graph/index.ts'

type Config = {
  id:string, version:number, enabledAt:number, watermark:number,
  internal:boolean, healthy:boolean, audience:string
}
type Backoff = { until:number, failures:number, reason:string }
type Hint = { version:number, misses:number }
type Bridge = Pick<Graph,'members'|'poll'|'get'|'subscriptions'|'notify'|'status'>
type Engine = (value:any)=>Promise<any>
const overlap = 120_000
const repairEvery = 30 * 60_000
const repairOverlap = 2 * 60 * 60_000
const when = (ms:number) => new Date(ms).toLocaleString('zh-CN',{hour12:false})

// SQLite owns the durable allowlist, versions and high-water marks. Nothing in
// this process is authoritative after a crash, including notification hints.
export class Sync {
  #graph: Bridge
  #call: Engine
  #tails = new Map<string,Promise<boolean>>()
  #backoff = new Map<string,Backoff>()
  #revoked = new Set<string>()
  #full?: Promise<void>
  #hints = new Set<string>()
  #pending = new Map<string,Map<string,Hint>>()
  #repairAt = new Map<string,number>()
  #draining = false
  #blockedUntil = 0
  #completed = 0
  #subscriptions: {chat:string,expiresAt:number}[] = []
  #subFailure?: Backoff

  constructor(graph:Bridge,call:Engine) {
    this.#graph = graph
    this.#call = call
  }

  async #config():Promise<Config[]> {
    const rows = await this.#call({op:'_config'})
    if (!Array.isArray(rows)) throw new Error('监控配置不可用')
    return rows
  }
  async #current(c:Config) {
    const rows = await this.#config()
    return rows.some(row => row.id===c.id && row.version===c.version)
  }

  #retry(err:unknown, previous?:Backoff, subscription=false):Backoff {
    const failures = (previous?.failures ?? 0)+1
    const status = err instanceof GraphError ? err.status : 0
    const throttled = status===429 || status===503
    const reason = throttled ? '服务限流或暂不可用' : [401,403].includes(status) ? '授权失效' : '同步中断'
    const delay = throttled && err instanceof GraphError ? err.retryAfter || 30 : 0
    const until = Date.now() + Math.max(delay,Math.min(60,2**Math.min(failures,6)))*1000
    if (throttled && !subscription) this.#blockedUntil = Math.max(this.#blockedUntil,until)
    return { failures, until, reason }
  }

  async #fail(c:Config, revoked:boolean, reason:Backoff) {
    this.#backoff.set(c.id,reason)
    if (revoked) this.#revoked.add(c.id)
    // A disabled or reconfigured chat belongs to a different policy epoch.
    if (await this.#current(c))
      await this.#call({ op:'_fail',chat:c.id,revoked })
    return false
  }

  async #scan(chat:string,sources:string[]) {
    const c = (await this.#config()).find(row=>row.id===chat)
    if (!c) return false
    const previous = this.#backoff.get(chat)
    if (previous && previous.until > Date.now()) return false
    if (this.#blockedUntil > Date.now())
      return this.#fail(c,false,{until:this.#blockedUntil,failures:1,reason:'服务限流或暂不可用'})
    const denied = () => this.#fail(c,true,{until:Date.now()+30_000,failures:1,reason:'权限或成员不符合要求'})
    if (!c.internal && !c.healthy && this.#revoked.has(chat)) return false
    if (!c.internal || !this.#graph.status().connected) return denied()
    try {
      if (![c.enabledAt,c.watermark].every(x=>Number.isSafeInteger(x) && x>=0))
        throw new Error('检查点无效')
      const audience = await this.#graph.members(chat)
      if (!audience.internal) return denied()
      if (!await this.#current(c)) return false
      const batch = { op:'_batch',chat,version:c.version,internal:true }
      if (audience.fingerprint !== c.audience) {
        // Downgrade before reading any more content under a changed audience.
        await this.#call({...batch,fingerprint:audience.fingerprint,messages:[],watermark:c.watermark})
        this.#backoff.delete(chat)
        return false
      }
      // Startup and periodic sweeps cover indexing delays and notifications
      // lost during a restart. Always respect the local activation boundary.
      const repair = Date.now() >= (this.#repairAt.get(chat) ?? 0)
      const after = Math.max(0,c.enabledAt-1,c.watermark-(repair ? repairOverlap : overlap))
      const pending = this.#pending.get(chat)
      if (pending) for (const [id,hint] of pending) {
        if (hint.version!==c.version) pending.delete(id)
      }
      // Preserve a notification received while an older copy is in flight.
      const hints = new Map(pending)
      const {messages,watermark} = await this.#graph.poll(chat,after)
      const byId = new Map(messages.map(message=>[message.id,message]))
      let valid = true
      const required = new Set(sources)
      for (const id of new Set([...hints.keys(),...required])) {
        if (!await this.#current(c)) return false
        const hint = hints.get(id)
        if (hint && pending?.get(id)!==hint && !required.has(id)) continue
        const message = await this.#graph.get(chat,id).catch(err=>{
          // A permanently removed optional hint must not block the entire chat.
          // Retry first (eventual consistency), then schedule a wider sweep.
          // Never waive the reference check for an outbound message.
          if (hint && pending?.get(id)===hint && !required.has(id) &&
              err instanceof GraphError && err.status===404 && ++hint.misses>=3) {
            pending.delete(id)
            this.#repairAt.delete(chat)
          }
          throw err
        })
        if (message.chat !== chat || message.id !== id) throw new Error('消息引用错位')
        const polled = byId.get(id)
        if (polled && (polled.modified>message.modified || (polled.deleted && !message.deleted)))
          throw new Error('回源结果滞后')
        if (message.deleted && required.has(id)) valid = false
        byId.set(id,message)
      }
      // Recheck membership before accepting bodies or performing a preflight.
      // The audience may have changed during a long multi-page request.
      const final = byId.size ? await this.#graph.members(chat) : audience
      if (!final.internal) return denied()
      if (!await this.#current(c)) return false
      if (!this.#graph.status().connected) return denied()
      if (final.fingerprint!==c.audience) {
        await this.#call({...batch,fingerprint:final.fingerprint,messages:[],watermark:c.watermark})
        this.#backoff.delete(chat)
        return false
      }
      const ids = new Set(final.ids)
      for (const [id,item] of byId) {
        if (item.deleted || item.system || item.fromSelf || ids.has(item.authorId)) continue
        // Revisions from a former member still invalidate dependent evidence.
        // Their bodies must not start work or be treated as learnable input.
        byId.set(id,{...item,author:'',authorId:'',body:'',system:true})
        if (sources.includes(id)) valid=false
      }
      await this.#call({...batch,fingerprint:final.fingerprint,messages:[...byId.values()],watermark})
      this.#completed = Date.now()
      if (repair) this.#repairAt.set(chat,this.#completed+repairEvery)
      if (pending) {
        for (const [id,hint] of hints) if (pending.get(id)===hint) pending.delete(id)
        if (!pending.size && this.#pending.get(chat)===pending) this.#pending.delete(chat)
      }
      this.#backoff.delete(chat)
      this.#revoked.delete(chat)
      return valid && !this.#pending.get(chat)?.size
    } catch(err) {
      const revoked = !this.#graph.status().connected || (err instanceof GraphError &&
        ([401,403].includes(err.status) || err.code==='unsupported_chat'))
      return this.#fail(c,revoked,this.#retry(err,previous))
    }
  }

  one(chat:string,sources:string[]=[]):Promise<boolean> {
    // Never reuse an earlier background poll as a sender's freshness check.
    const tail = this.#tails.get(chat)
    const current = (tail ?? Promise.resolve()).then(()=>this.#scan(chat,sources))
      .catch(()=>false).finally(()=>{ if(this.#tails.get(chat)===current) this.#tails.delete(chat) })
    this.#tails.set(chat,current)
    return current
  }

  async #many(ids:string[]) {
    let index = 0
    const worker = async () => {
      while (index<ids.length) await this.one(ids[index++])
    }
    await Promise.all(Array.from({length:Math.min(3,ids.length)},worker))
  }

  async #cycle() {
    const enabled = await this.#config()
    const ids = new Set(enabled.map(c=>c.id))
    for (const chat of this.#backoff.keys()) if (!ids.has(chat)) this.#backoff.delete(chat)
    for (const chat of this.#revoked) if (!ids.has(chat)) this.#revoked.delete(chat)
    for (const chat of this.#pending.keys()) if (!ids.has(chat)) this.#pending.delete(chat)
    for (const chat of this.#repairAt.keys()) if (!ids.has(chat)) this.#repairAt.delete(chat)
    await this.#many([...ids])
    if (!this.#graph.status().connected || this.#blockedUntil>Date.now() ||
        (this.#subFailure && this.#subFailure.until>Date.now())) return
    // Connection failures need not delete existing subscriptions. A chat that
    // was explicitly disabled or revoked is absent from this allowlist.
    const active = (await this.#config()).filter(c=>c.internal && !this.#revoked.has(c.id))
    try {
      this.#subscriptions = await this.#graph.subscriptions(active.map(c=>c.id))
      this.#subFailure = undefined
    } catch(err) {
      // Subscription endpoints may be denied independently of reading chats.
      // Leave revocation to each chat's own membership and read checks.
      this.#subFailure = this.#retry(err,this.#subFailure,true)
      if (!this.#graph.status().connected)
        for (const c of active) await this.#fail(c,false,this.#subFailure)
    }
  }

  all():Promise<void> {
    this.#full ??= this.#cycle().finally(()=>{this.#full=undefined})
    return this.#full
  }

  async notify(payload:unknown):Promise<void> {
    const changes:Change[] = []
    const hinted = this.#graph.notify(payload,changes)
    if (!hinted.length) return
    const enabled = new Map((await this.#config()).filter(c=>c.internal).map(c=>[c.id,c.version]))
    for (const {chat,id,change} of changes) {
      const version = enabled.get(chat)
      if (version===undefined) continue
      if (change==='deleted') {
        await this.#call({op:'_deleted',chat,msg:id})
        this.#pending.get(chat)?.delete(id)
      } else {
        const pending = this.#pending.get(chat) ?? new Map<string,Hint>()
        pending.set(id,{version,misses:0})
        this.#pending.set(chat,pending)
      }
    }
    for (const chat of hinted) if (enabled.has(chat)) this.#hints.add(chat)
    if (this.#draining || !this.#hints.size) return
    this.#draining = true
    // Respond after local tombstones, without making Graph wait for network I/O.
    setImmediate(async () => {
      try {
        while (this.#hints.size) {
          const pending = [...this.#hints]
          this.#hints.clear()
          await this.#many(pending)
        }
      } finally { this.#draining=false }
    })
  }

  summary():string {
    const parts = [this.#completed?'最近补偿 '+when(this.#completed):'尚未完成补偿']
    const active = this.#subscriptions.filter(s=>s.expiresAt > Date.now())
    parts.push(active.length?'订阅 '+active.length+' 个，最早到期 '+when(Math.min(...active.map(s=>s.expiresAt))):'定期轮询')
    if (this.#subFailure) parts.push('订阅异常，等待重试')
    if (this.#backoff.size) {
      const reasons = new Set([...this.#backoff.values()].map(b=>b.reason))
      parts.push(this.#backoff.size+' 个聊天异常（'+[...reasons].join('、')+'）')
    }
    if (this.#blockedUntil > Date.now()) parts.push('退避至 '+when(this.#blockedUntil))
    return parts.join(' · ')
  }
}
