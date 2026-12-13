// End-to-end over the same stdio bridge as the dashboard. Only the remote
// Graph transport is replaced. No real database file, user token or POST.
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { Engine } from './engine.ts'
import { Sync } from './sync.ts'
import { GraphError, type Message, type Change } from './graph/index.ts'

const start = Date.UTC(2026,0,10,8)
const project = '同步验收'
const meeting = '评审安排在周三上午十点。'
function message(id:string, overrides:Partial<Message> = {}):Message {
  return {id,chat:'team',author:'同事',authorId:'peer',body:'评审几点开始？',time:start+1000,
    modified:start+1000,etag:'1',deleted:false,system:false,fromSelf:false,...overrides}
}

async function fixture(t:TestContext) {
  const db = new Engine(':memory:','live','tenant','owner')
  t.after(()=>db.close())
  const clock = {now:start}
  const call = (v:any) => db.call(v,clock.now)
  const state = () => call({op:'state'})
  const cfg = () => call({op:'_config'})
  const requests: string[]=[]
  const feed: Message[]=[]
  const graph = {
    status:()=>({tenant:'tenant',owner:'owner',canSend:false,connected:true,expiresAt:clock.now+60_000}),
    async members(chat:string) {
      requests.push('members:'+chat)
      return {fingerprint:chat+'-v1',internal:true,ids:['owner','peer']}
    },
    async poll(chat:string,since:number) {
      requests.push('poll:'+chat+':'+since)
      return {watermark:clock.now,messages:feed.filter(m=>m.chat===chat && m.modified>since)}
    },
    async get(chat:string,id:string) {
      requests.push('get:'+chat+':'+id)
      const match = feed.find(m=>m.chat===chat && m.id===id)
      if (!match) throw new GraphError('graph_http_404',404)
      return match
    },
    async subscriptions(ids:string[]) {
      requests.push('subscriptions:'+ids.join(','))
      return ids.map(chat=>({chat,expiresAt:clock.now+86400_000}))
    },
    notify(payload:unknown, changes?:Change[]) {
      const trusted = payload as Change[]
      changes?.push(...trusted)
      return trusted.map(c=>c.chat)
    }
  }
  const sync = new Sync(graph,call)
  const configure = (id:string,mode='draft')=>call({
    op:'chat',id,project,name:id,version:0,level:1,mode,internal:true,learn:true,work:true,
    quietStart:0,quietEnd:0,fingerprint:id+'-v1'
  })
  const fact = (source?:number)=>call({op:'fact',project,topic:'评审',value:meeting,kind:'fact',level:1,
    chats:['team'],source})
  async function flush() {
    clock.now+=9000
    await call({op:'_tick',model:false,auto:false,hour:16})
  }
  // Exercise the production approval/claim path without any remote sender.
  async function queue(source?:number) {
    await fact(source)
    clock.now+=1000
    feed.push(message('question',{time:clock.now,modified:clock.now}))
    assert.equal(await sync.one('team'),true)
    await flush()
    const draft = (await state()).events.find((e:any)=>e.chat==='team')
    assert.equal(draft.route,'draft')
    assert.equal(draft.draft,meeting+'\n（AI 助手回复）')
    await call({op:'approve',id:draft.id,version:draft.version,canSend:true})
    const [item] = await call({op:'_pending'})
    assert.equal(item.id,draft.id)
    assert.deepEqual(item.sources,['question'])
    return item
  }
  await configure('team')
  await configure('unselected','off')
  return {sync,clock,call,state,cfg,requests,feed,graph,configure,fact,flush,queue}
}

for (const separate of [false,true]) test('older question modified after the owner replied stays closed, separate batches='+separate,async t=>{
  const {sync,feed,clock,call,state,flush,fact} = await fixture(t)
  await sync.one('team')
  await fact()
  clock.now+=4000
  feed.push(message('answer',{time:start+2000,modified:start+2000,body:'已答复',authorId:'owner',fromSelf:true}))
  if(separate)assert.equal(await sync.one('team'),true)
  feed.push(message('question',{modified:start+3000,etag:'reaction'}))
  assert.equal(await sync.one('team'),true)
  await flush()
  const older=(await state()).events.find((e:any)=>e.author==='同事'&&e.time===start+1000)
  assert.equal(older.route,'takeover')
  assert.equal(older.draft,null)
  await assert.rejects(call({op:'approve',id:older.id,version:older.version,canSend:true}))
  assert.deepEqual(await call({op:'_pending'}),[])
  feed.push(message('next',{time:clock.now,modified:clock.now}))
  await sync.one('team')
  await flush()
  assert.equal((await state()).events[0].route,'draft')
})

test('live inbox accepts only selected chats and never backfills old messages as new work',async t=>{
  const {sync,feed,clock,call,state,cfg,requests,flush,fact} = await fixture(t)
  assert.deepEqual((await cfg()).map((c:any)=>c.id),['team'])
  assert.equal(await sync.one('unselected'),false)
  assert.equal(await sync.one('unknown'),false)
  assert.equal(requests.length,0)
  feed.push(message('old',{time:start-5000,body:'不可补发的历史消息'}),
    message('disabled',{chat:'unselected',body:'未选择的群'}),
    message('one',{time:start,modified:start,body:'评审'}),
    message('two',{body:'几点开始？'}))
  clock.now+=2000
  await sync.all()
  assert.ok(requests.includes('poll:team:'+(start-1)))
  assert.ok(requests.includes('subscriptions:team'))
  assert.equal(requests.some(r=>r.includes('unselected')),false)
  assert.equal((await cfg())[0].watermark,clock.now)
  await fact()
  assert.equal((await state()).events[0].draft,null)
  await flush()
  const snapshot = await state()
  assert.equal(snapshot.events.length,1)
  assert.equal(snapshot.events[0].body,'评审\n几点开始？')
  assert.equal(snapshot.events[0].route,'draft')
  assert.deepEqual(snapshot.events[0].evidence,['评审 · v1'])
  assert.equal(snapshot.tickets.length,0)
  // The Graph etag changed only because of a reaction. No second decision.
  feed[3] = {...feed[3],etag:'reaction',modified:clock.now}
  await sync.all()
  await sync.all()
  assert.deepEqual((await state()).events,snapshot.events)
  assert.deepEqual(await call({op:'_pending'}),[])
})

test('source recheck catches a late edit even when listing pages still show the old message',async t=>{
  const {sync,clock,call,graph,queue,state} = await fixture(t)
  await sync.all()
  const pending = await queue()
  graph.get=async(chat,id)=>message(id,{chat,etag:'2',body:'改问别的事',modified:clock.now})
  const verified = await sync.one(pending.chat,pending.sources)
  assert.equal(verified,true)
  assert.equal(await call({op:'_claim',id:pending.id,verified}),null)
  const {events}=await state()
  assert.equal(events.length,1)
  assert.equal(events[0].body,'改问别的事')
  assert.equal(events[0].route,'review')
  assert.equal(events[0].draft,null)
})

test('preflight includes every part of an upstream episode and revokes after its first part changes',async t=>{
  const {sync,clock,feed,configure,queue,state,call,flush,graph} = await fixture(t)
  await configure('source','observe')
  clock.now+=3000
  feed.push(message('part-1',{chat:'source',body:'评审日期为周三。'}),
    message('part-2',{chat:'source',time:start+2000,modified:start+2000,body:'上午十点。'}))
  await sync.all()
  await flush()
  const source = (await state()).events[0]
  assert.match(source.body,/周三。\n上午十点。/)
  const pending=await queue(source.id)
  const ids=pending.upstream.map((row:any)=>row.msg)
  assert.deepEqual(ids,['part-1','part-2'])
  const original=graph.get
  graph.get=async(chat,id)=>id==='part-1'?message(id,{chat,body:'日期待定',etag:'2',modified:clock.now}):original(chat,id)
  assert.equal(await sync.one('source',ids),true)
  assert.equal(await call({op:'_claim',id:pending.id,verified:true}),null)
  assert.deepEqual((await state()).facts,[])
})

test('verified delete erases a learned upstream fact, freezes its downstream draft and defeats stale replays',async t=>{
  const {sync,clock,feed,configure,queue,state,call,flush} = await fixture(t)
  await configure('source','observe')
  clock.now+=1000
  feed.push(message('source-message',{chat:'source',body:'已确认周三上午十点评审。'}))
  await sync.all()
  await flush()
  const source = (await state()).events[0]
  assert.equal(source.route,'observe')
  const pending = await queue(source.id)
  assert.deepEqual(pending.upstream,[{chat:'source',msg:'source-message'}])
  await sync.notify([{chat:'source',id:'source-message',change:'deleted'}])
  const first = await state()
  assert.deepEqual(first.facts,[])
  assert.equal(first.events.find((e:any)=>e.chat==='team').draft,null)
  assert.deepEqual(await call({op:'_pending'}),[])
  // Drain the asynchronous webhook sync, then force a second overlapping poll.
  await yieldTurn()
  await sync.one('source')
  const deleted = (await state()).events.find((e:any)=>e.chat==='source')
  assert.equal(deleted.route,'deleted')
  assert.equal(deleted.body,'')
  assert.equal(deleted.author,'')
  assert.equal(await call({op:'_claim',id:pending.id,verified:true}),null)
})

test('changed internal audience returns to observation and invalidates pending grants',async t=>{
  const {sync,graph,state,call,queue} = await fixture(t)
  await sync.all()
  const pending = await queue()
  graph.members=async()=>({internal:true,fingerprint:'team-v2',ids:['owner','peer','other']})
  assert.equal(await sync.one('team',pending.sources),false)
  const after=await state()
  const current = after.chats.find((c:any)=>c.id==='team')
  assert.equal(current.mode,'observe')
  assert.equal(current.level,0)
  assert.equal(current.work,false)
  assert.equal(current.learn,false)
  assert.equal(after.events[0].route,'stale')
  assert.deepEqual(after.facts[0].chats,[])
  assert.equal(await call({op:'_claim',id:pending.id,verified:true}),null)
})

test('owner reply observed at preflight takes over the queued draft',async t=>{
  const {sync,clock,call,state,feed,queue,requests} = await fixture(t)
  await sync.all()
  const pending = await queue()
  feed.push(message('manual',{author:'本人',authorId:'owner',body:'已经回复',fromSelf:true,
    time:clock.now,modified:clock.now}))
  const verified=await sync.one('team',pending.sources)
  assert.equal(verified,true)
  assert.ok(requests.includes('get:team:question'))
  assert.equal(await call({op:'_claim',id:pending.id,verified}),null)
  const {events}=await state()
  assert.equal(events.find((e:any)=>e.id===pending.id).route,'takeover')
  assert.deepEqual(await call({op:'_pending'}),[])
})

test('Graph authorization loss disables the chat, blocks pending delivery and removes future pulls',async t=>{
  const {sync,graph,state,call,cfg,queue,requests}=await fixture(t)
  await sync.all()
  const pending=await queue()
  graph.members=async()=>{throw new GraphError('graph_http_403',403)}
  assert.equal(await sync.one('team',pending.sources),false)
  assert.deepEqual(await cfg(),[])
  const current=(await state()).chats.find((c:any)=>c.id==='team')
  assert.equal(current.mode,'off')
  assert.equal(current.healthy,false)
  assert.equal(await call({op:'_claim',id:pending.id,verified:true}),null)
  requests.length=0
  await sync.all()
  assert.deepEqual(requests,['subscriptions:'])
})

test('happy preflight returns only one claim and the local receipt suppresses an echo',async t=>{
  const {sync,queue,call,clock,feed,state}=await fixture(t)
  await sync.all()
  const pending=await queue()
  const verified=await sync.one('team',pending.sources)
  const request = {op:'_claim',id:pending.id,verified}
  const claimed=await call(request)
  assert.equal(claimed.chat,'team')
  assert.equal(claimed.text,meeting+'\n（AI 助手回复）')
  assert.equal(await call(request),null)
  await call({op:'_settle',id:pending.id,status:'sent',receipt:'reply-id'})
  feed.push(message('reply-id',{authorId:'owner',body:claimed.text,fromSelf:true,time:clock.now,modified:clock.now}))
  await sync.all()
  const {events}=await state()
  assert.equal(events.find((e:any)=>e.id===pending.id).route,'sent')
  assert.equal(events.find((e:any)=>e.id!==pending.id).route,'ignore')
  assert.deepEqual(await call({op:'_pending'}),[])
})
