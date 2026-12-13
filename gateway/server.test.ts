import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {start} from './server.ts'
import {Engine} from './engine.ts'
import {Service} from './service.ts'
import type {Graph} from './graph/index.ts'

type Runtime=Awaited<ReturnType<typeof start>>
async function request(r:Runtime,op?:object,expected=200){
  const token=new URLSearchParams(new URL(r.url).hash.slice(1)).get('token')
  const response=await fetch(r.origin+(op?'/api/action':'/api/state'),{
    method:op?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:op?JSON.stringify(op):undefined
  })
  const body:any=await response.json()
  assert.equal(response.status,expected,body.error)
  return body
}
test('owner API blocks anonymous, cross-origin and internal engine operations',async t=>{
  const r=await start('demo',0,':memory:')
  t.after(()=>r.close())
  assert.equal((await fetch(r.origin+'/api/state')).status,401)
  assert.equal((await fetch(r.origin+'/api/state',{headers:{origin:'https://example.org'}})).status,403)
  assert.equal((await fetch(r.origin+'/../data/demo.sqlite')).status,404)
  const page=await fetch(r.origin)
  assert.equal(page.status,200)
  assert.match(page.headers.get('content-security-policy')??'',/frame-ancestors/)
  assert.doesNotMatch(await page.text(),/token=/)
  for(const op of ['_claim','_lease','_batch','_settle'])await request(r,{op},409)
})
test('real HTTP and SQLite preserve approvals across a restart, isolate demo, handle stale versions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'caeiro-test-'))
  const file=join(dir,'test.sqlite')
  let r=await start('demo',0,file)
  t.after(async()=>{r.close();await rm(dir,{force:true,recursive:true,maxRetries:5,retryDelay:150})})
  const state=await request(r)
  assert.equal(state.graph.connected,false)
  assert.equal(state.tickets[0].state,'done')
  const event=state.events[0]
  const edited=await request(r,{op:'edit',id:event.id,version:event.version,body:'演示修订'})
  await request(r,{op:'approve',id:event.id,version:event.version},409)
  const op={op:'approve',id:event.id,version:edited.events[0].version}
  await request(r,op)
  await request(r,op,409)
  r.close()
  r=await start('demo',0,file)
  const saved=(await request(r)).events.find((e:any)=>e.id===event.id)
  assert.equal(saved.route,'sent')
  assert.equal(saved.draft,'演示修订\n（AI 助手回复）')
  await request(r,{op:'pause',paused:true})
  const state2=await request(r,{op:'inject',author:'新同事',chat:'dev',body:'查询 Clade 项目进度'})
  assert.equal(state2.events[0].route,'draft')
  assert.equal(state2.tickets[0].kind,'clade')
  await request(r,{op:'approve',id:state2.events[0].id,version:state2.events[0].version},409)
  await request(r,{op:'propose',id:state2.tickets[0].id,text:'一项合成提议'})
  await request(r,{op:'propose',id:state2.tickets[0].id,text:'同一工单禁止重复提交'},409)
})
test('live path with synthetic transport rechecks sources, sends once, stops on a moved audience',async t=>{
  const db=new Engine(':memory:','live','synthetic','owner')
  const epoch=Date.now()-100_000
  const sent:string[]=[]
  let audience='group-a'
  const fixture={
    status:()=>({connected:true,canSend:true,tenant:'synthetic',owner:'owner'}),
    members:async()=>({internal:true,fingerprint:audience,ids:['owner','peer']}),
    poll:async()=>({watermark:Date.now(),messages:[]}),
    get:async (_chat:string,msg:string)=>incoming(msg),
    send:async(chat:string,text:string)=>{assert.equal(chat,'test');sent.push(text);return {status:'sent',id:'remote-1'}}
  } as unknown as Graph
  const app=new Service(db,fixture)
  t.after(()=>app.close())
  const incoming=(id:string)=>({chat:'test',id,etag:'1',author:'N',authorId:'peer',body:'例会时间？',
    time:epoch+1000,modified:epoch+1000,fromSelf:false,system:false,deleted:false})
  const prepare=async(id:string)=>{
    await db.call({op:'_batch',version:1,chat:'test',internal:true,fingerprint:'group-a',messages:[incoming(id)],watermark:epoch+2000},epoch+2000)
    await db.call({op:'_tick'},epoch+12000)
    const ev=(await app.state()).events[0]
    assert.equal(ev.route,'draft')
    await db.call({op:'approve',id:ev.id,version:ev.version,canSend:true})
  }
  await db.call({op:'chat',id:'test',name:'测试',project:'P',version:0,level:1,learn:false,internal:true,
    work:false,mode:'draft',quietStart:0,quietEnd:0,fingerprint:'group-a'},epoch)
  await app.sync!.one('test')
  await db.call({op:'fact',topic:'例会',kind:'fact',value:'周三上午',project:'P',level:1,chats:['test']},epoch+500)
  await prepare('01')
  await app.deliver()
  await app.deliver()
  assert.deepEqual(sent,['周三上午\n（AI 助手回复）'])
  await prepare('02')
  audience='group-b'
  await app.deliver()
  assert.equal(sent.length,1)
  assert.equal((await app.state()).events[0].route,'stale')
})
