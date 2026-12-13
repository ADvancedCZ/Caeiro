import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { GraphError, type Change, type Message } from './graph/index.ts'
import { Sync } from './sync.ts'

function message(id:string, changes:Partial<Message>={}):Message {
  return { id,chat:'enabled',author:'peer',authorId:'peer',time:900_001,modified:900_001,
    etag:'1',body:'old',fromSelf:false,system:false,deleted:false,...changes }
}

function fixture() {
  const chat = {id:'enabled',version:1,enabledAt:100_000,watermark:900_000,internal:true,healthy:true,audience:'a'}
  const config = [chat]
  const db:any[] = []
  const network:string[] = []
  const call = async (v:any) => {
    if(v.op==='_config') return structuredClone(config)
    db.push(v)
    if(v.op==='_batch') {
      if(v.version!==chat.version) throw new Error('stale')
      chat.watermark = v.watermark
      chat.healthy = true
      chat.audience = v.fingerprint
    }
    if(v.op==='_fail') {
      chat.healthy=false
      if(v.revoked) chat.internal=false
    }
    return {ok:true}
  }
  const graph = {
    status:()=>({connected:true,canSend:true,expiresAt:0,tenant:'test',owner:'owner'}),
    async members(id:string) {
      network.push('members '+id)
      return { internal:true, fingerprint:'a', ids:['owner','peer'] }
    },
    async poll(id:string,since:number) {
      network.push('poll '+id+' '+since)
      return {messages:[message('old')],watermark:1_200_000}
    },
    async get(chat:string,id:string) {
      network.push('get '+id)
      return message(id,{chat,modified:910_000,etag:'2',body:'new'})
    },
    async subscriptions(ids:string[]) {
      network.push('subscribe '+ids.join(','))
      return ids.map(chat=>({chat,expiresAt:Date.now()+60_000}))
    },
    notify(_:unknown, changes?:Change[]) {
      changes?.push({chat:chat.id,id:'gone',change:'deleted'},{chat:'disabled',id:'other',change:'deleted'})
      return [chat.id,'disabled']
    }
  }
  return {sync:new Sync(graph,call),graph,db,network,chat,config}
}

test('only active internal chats can be read and source versions supersede poll copies',async ()=>{
  const {sync,db,network} = fixture()
  assert.equal(await sync.one('disabled'),false)
  assert.deepEqual(network,[])
  assert.equal(await sync.one('enabled',['old','linked','old']),true)
  assert.deepEqual(network,['members enabled','poll enabled 99999','get old','get linked','members enabled'])
  assert.deepEqual(db[0].messages.map((m:Message)=>[m.id,m.body]),[['old','new'],['linked','new']])
  assert.equal(db[0].watermark,1_200_000)
  assert.equal(db[0].version,1)
  assert.equal(db[0].fingerprint,'a')
  assert.match(sync.summary(),/最近补偿/)
})

test('configured external, changed to guest, revoked and unsupported chats never fetch bodies',async ()=>{
  for(const kind of ['external','guest','forbidden','meeting']) {
    const {graph,chat,sync,db,network}=fixture()
    if(kind==='external') chat.internal=false
    graph.members=async ()=>{
      if(kind==='forbidden') throw new GraphError('graph_http_403',403)
      if(kind==='meeting') throw new GraphError('unsupported_chat')
      return {fingerprint:'x',internal:false,ids:[]}
    }
    assert.equal(await sync.one(chat.id,['old']),false)
    assert.deepEqual(network,[])
    assert.deepEqual(db,[{op:'_fail',chat:chat.id,revoked:true}])
  }
})

test('changed internal audience before/during preflight discards bodies without advancing cursor',async ()=>{
  for(const changedAt of [1,2]) {
    const {graph,sync,db,chat} = fixture()
    let reads=0
    graph.members=async()=>({fingerprint:++reads===changedAt?'b':'a',internal:true,ids:['owner','peer']})
    assert.equal(await sync.one(chat.id,['old']),false)
    assert.equal(db[0].fingerprint,'b')
    assert.deepEqual(db[0].messages,[])
    assert.equal(chat.watermark,900_000)
  }
})

test('in-flight config changes stop the read before polling and do not overwrite the new policy',async ()=>{
  const {graph,sync,db,network,chat} = fixture()
  graph.members=async()=>{chat.version++;return {internal:true,fingerprint:'a',ids:[]}}
  assert.equal(await sync.one(chat.id),false)
  assert.deepEqual(network,[])
  assert.deepEqual(db,[])
})

test('source verification fails closed on deleted messages or missing evidence',async ()=>{
  const a = fixture()
  a.graph.get=async(_,id)=>message(id,{body:'',deleted:true})
  assert.equal(await a.sync.one(a.chat.id,['old']),false)
  assert.equal(a.db[0].messages[0].deleted,true)
  const b = fixture()
  b.graph.get=async()=>{throw new GraphError('graph_http_404',404)}
  assert.equal(await b.sync.one(b.chat.id,['old']),false)
  assert.equal(b.chat.healthy,false)
  assert.equal(b.chat.watermark,900_000)
})

test('throttling freezes progress and prevents a fast periodic retry including subscriptions',async ()=>{
  const {sync,graph,chat,network} = fixture()
  graph.poll=async()=>{throw new GraphError('throttled',429,45)}
  await sync.all()
  assert.equal(await sync.one(chat.id),false)
  assert.deepEqual(network,['members enabled'])
  assert.equal(chat.watermark,900_000)
  assert.equal(chat.healthy,false)
  assert.match(sync.summary(),/退避/)
  assert.doesNotMatch(sync.summary(),/enabled/)
})

test('duplicate periodic scans coalesce; delivery waits, then revalidates on a fresh scan',async ()=>{
  const {sync,graph,network,chat} = fixture()
  const gate = Promise.withResolvers<void>()
  const original = graph.poll
  graph.poll=async (id,since)=>{await gate.promise;return original(id,since)}
  const first = sync.all()
  const duplicate = sync.all()
  await yieldTurn()
  const send = sync.one(chat.id,['old'])
  await yieldTurn()
  assert.deepEqual(network,['members enabled'])
  gate.resolve()
  await Promise.all([first,duplicate])
  assert.equal(await send,true)
  assert.deepEqual(network.filter(x=>x.startsWith('poll')),['poll enabled 99999','poll enabled 1080000'])
  assert.equal(network.filter(x=>x.startsWith('subscribe')).length,1)
  assert.match(sync.summary(),/订阅 1 个/)
})

test('verified deletes are committed before acknowledgment, background pulls stay in the allowlist',async ()=>{
  const {sync,db,network,chat} = fixture()
  chat.watermark=0
  await sync.notify({})
  assert.deepEqual(db,[{op:'_deleted',chat:chat.id,msg:'gone'}])
  assert.deepEqual(network,[])
  await yieldTurn()
  assert.deepEqual(network,['members enabled','poll enabled 99999','members enabled'])
  assert.equal(db[1].op,'_batch')
})

test('ordinary polling discards all bodies if an external member joined mid-page',async ()=>{
  const {sync,graph,db,chat}=fixture()
  let checks=0
  graph.members=async()=>({internal:++checks===1,fingerprint:'a',ids:['owner','peer']})
  assert.equal(await sync.one(chat.id),false)
  assert.deepEqual(db,[{op:'_fail',chat:chat.id,revoked:true}])
  assert.equal(chat.watermark,900_000)
})

test('a sender outside the verified roster cannot start work or justify a reply',async ()=>{
  const {sync,graph,db,chat}=fixture()
  graph.members=async()=>({internal:true,fingerprint:'a',ids:['owner','other']})
  assert.equal(await sync.one(chat.id,['old']),false)
  assert.equal(db[0].messages[0].system,true)
  assert.equal(db[0].messages[0].body,'')
})

test('subscription errors including permission and throttling errors never revoke readable chats',async ()=>{
  for(const status of [0,401,403,429,503]) {
    const {sync,graph,chat,db} = fixture()
    let attempts=0
    graph.subscriptions=async()=>{attempts++;throw new GraphError('subscription_error',status,60)}
    await sync.all()
    assert.match(sync.summary(),/订阅异常/)
    assert.equal(chat.healthy,true)
    assert.equal(chat.internal,true)
    assert.equal(chat.watermark,1_200_000)
    await sync.all()
    assert.equal(attempts,1)
    assert.deepEqual(db.map(v=>v.op),['_batch','_batch'])
  }
})

test('startup and periodic repairs widen the overlap without advancing it on failed pulls',async t=>{
  const {sync,graph,chat,network} = fixture()
  let now=12_000_000
  t.mock.method(Date,'now',()=>now)
  chat.watermark=now
  let fail=false
  graph.poll=async (_,after)=>{
    network.push(String(now-after))
    if(fail)throw new GraphError('transport_error')
    return {messages:[],watermark:now}
  }
  assert.equal(await sync.one(chat.id),true)
  assert.equal(await sync.one(chat.id),true)
  now+=30*60_000
  fail=true
  assert.equal(await sync.one(chat.id),false)
  assert.equal(chat.watermark,12_000_000)
  now+=3000
  fail=false
  assert.equal(await sync.one(chat.id),true)
  assert.deepEqual(network.filter(x=>!x.startsWith('members')),['7200000','120000','9000000','9003000'])
})

function webhookFixture() {
  const f=fixture()
  f.graph.notify=(payload,changes)=>{
    const items=payload as Change[]
    changes?.push(...items)
    return items.map(({chat})=>chat)
  }
  f.graph.poll=async (chat,after)=>{
    f.network.push('poll '+chat+' '+after)
    return {messages:[],watermark:12_000_000}
  }
  f.chat.watermark=11_000_000
  return f
}

test('verified delayed changes fetch by ID outside the poll window, deduplicate and recheck membership',async ()=>{
  const {sync,db,chat,network}=webhookFixture()
  const created={chat:chat.id,id:'late',change:'created'}
  await sync.notify([created,created,{...created,id:'older',change:'updated'},{...created,chat:'disabled'}])
  assert.equal(network.length,0)
  await yieldTurn()
  assert.deepEqual(network,['members enabled','poll enabled 3800000','get late','get older','members enabled'])
  assert.deepEqual(db[0].messages.map((m:Message)=>[m.id,m.modified]),[['late',910000],['older',910000]])
  assert.equal(await sync.one(chat.id),true)
  assert.equal(db[1].messages.length,0)
  assert.equal(network.filter(x=>x.startsWith('get')).length,2)
})

test('verified changes respect membership before and after GET and are scoped to the policy version',async ()=>{
  for(const transition of ['before','after','policy','disabled']) {
    const {sync,db,chat,config,network,graph}=webhookFixture()
    let checks=0
    graph.members=async()=>({internal:++checks!==(transition==='before'?1:2),fingerprint:'a',ids:['owner','peer']})
    await sync.notify([{chat:chat.id,id:'late',change:'updated'}])
    if(transition==='policy')chat.version++
    if(transition==='disabled')config.length=0
    await yieldTurn()
    assert.equal(network.includes('get late'),transition==='after')
    assert.ok(db.every(v=>!v.messages?.length))
    if(transition==='before'||transition==='after'){
      assert.equal(chat.watermark,11_000_000)
      assert.equal(db[0].revoked,true)
    }
  }
})

test('failed notification GET retains its ID across retry and coalesces with send verification',async t=>{
  const {sync,graph,network,chat,db}=webhookFixture()
  let now=12_000_000
  t.mock.method(Date,'now',()=>now)
  const get=graph.get
  graph.get=async()=>{throw new GraphError('transport_error')}
  await sync.notify([{chat:chat.id,id:'late',change:'updated'}])
  await yieldTurn()
  assert.equal(chat.watermark,11_000_000)
  assert.equal(chat.healthy,false)
  now+=3000
  graph.get=get
  assert.equal(await sync.one(chat.id,['late']),true)
  assert.equal(network.filter(x=>x==='get late').length,1)
  assert.equal(db[1].messages[0].id,'late')
  assert.equal(chat.watermark,12_000_000)
})

test('permanent 404 from a hint cannot wedge the chat or bypass a required reference',async t=>{
  const {sync,graph,chat}=webhookFixture()
  let now=12_000_000
  t.mock.method(Date,'now',()=>now)
  graph.get=async()=>{throw new GraphError('graph_http_404',404)}
  await sync.notify([{chat:chat.id,id:'late',change:'updated'}])
  await yieldTurn()
  for(let i=0;i<2;i++) {
    now+=60_000
    assert.equal(await sync.one(chat.id),false)
    assert.equal(chat.watermark,11_000_000)
  }
  now+=60_000
  assert.equal(await sync.one(chat.id),true)
  assert.equal(await sync.one(chat.id,['late']),false)
})

test('a second change to the same ID during GET schedules another verified fetch',async ()=>{
  const {sync,graph,chat,db}=webhookFixture()
  const gate = Promise.withResolvers<void>()
  let count=0
  graph.get=async(_,id)=>{
    const revision=++count
    if(revision===1)await gate.promise
    return message(id,{etag:String(revision)})
  }
  const changed=[{chat:chat.id,id:'late',change:'updated'}]
  await sync.notify(changed)
  await yieldTurn()
  assert.equal(count,1)
  await sync.notify(changed)
  gate.resolve()
  await yieldTurn()
  assert.deepEqual(db.map(v=>v.messages[0].etag),['1','2'])
})
