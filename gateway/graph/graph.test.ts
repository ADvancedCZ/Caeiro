import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGraph, GraphError, type Change } from './index.ts'

const { privateKey, publicKey } = generateKeyPairSync('rsa',{ modulusLength:2048 })
const tenant = '11111111-1111-1111-1111-111111111111'
const owner = '22222222-2222-2222-2222-222222222222'
const client = '33333333-3333-3333-3333-333333333333'
const peer = '44444444-4444-4444-4444-444444444444'
const chat = '19:abc@thread.v2'
const env = {
  CAEIRO_TENANT_ID: tenant, CAEIRO_OWNER_ID: owner, CAEIRO_CLIENT_ID: client,
  CAEIRO_CLIENT_SECRET: 'synthetic-secret', CAEIRO_REDIRECT_URI: 'http://localhost:4000/oauth/callback',
  CAEIRO_WEBHOOK_URL: 'https://app.invalid/hook'
}
const issuer = 'https://login.microsoftonline.com/'+tenant+'/v2.0'
const now = Math.floor(Date.now()/1000)
const claims = {tid:tenant,oid:owner,aud:client,iss:issuer,ver:'2.0',iat:now,nbf:now,exp:now+3600}
const sso = { ...claims, azp:'1fec8e78-bce4-4aaf-ab1b-5451cc387264', scp:'access_as_user' }
function jwt(payload: object) {
  const part = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const input = part({alg:'RS256',kid:'key'})+'.'+part(payload)
  return input+'.'+sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url')
}
const ok = (data: unknown, status = 200) => Response.json(data,{status})
const authErr = (e: unknown) => e instanceof GraphError && e.status === 401
const md = '2026-01-20T01:00:00.000Z'
function raw(id: string, changes: object = {}) {
  return { id, chatId:chat, messageType:'message', etag:'v1', createdDateTime:md,
    lastModifiedDateTime:md, body:{content:'<p>A &amp; B<br>中文&#33;</p>',contentType:'html'},
    from:{user:{id:peer,displayName:'User',userIdentityType:'aadUser'}},...changes }
}

// Every test injects a transport. No tenant or Graph endpoint is contacted.
function mock(override: Record<string,string> = {}) {
  const state = {
    api: ((_:URL, _init:RequestInit):Response => { throw new Error('unexpected request') }),
    posts:0, refreshes:0, auth: new URLSearchParams(), otherUser:false, expired:false
  }
  const transport = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input.toString())
    assert.equal(init.redirect,'error')
    if (url.hostname === 'login.microsoftonline.com') {
      if (url.pathname === '/'+tenant+'/discovery/v2.0/keys')
        return ok({keys:[{...publicKey.export({format:'jwk'}),kid:'key',use:'sig',issuer}]})
      assert.equal(url.pathname,'/'+tenant+'/oauth2/v2.0/token')
      const form = init.body as URLSearchParams
      if (form.get('grant_type') === 'authorization_code') {
        assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),
          state.auth.get('code_challenge'))
      } else {
        assert.equal(form.get('refresh_token'),'synthetic-refresh')
        state.refreshes++
        if (state.expired) return ok({error:'invalid_grant'},400)
      }
      return ok({
        access_token:'synthetic-access', refresh_token:'synthetic-refresh', expires_in:3600,
        token_type:'Bearer', scope:'Chat.Read ChatMessage.Send',
        id_token:jwt({...claims,nonce:state.auth.get('nonce'),oid:state.otherUser?peer:owner})
      })
    }
    assert.equal(url.origin,'https://graph.microsoft.com')
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-access')
    if (init.method === 'POST') state.posts++
    return state.api(url,init)
  }
  const graph = createGraph({...env,...override},transport)!
  const connect = async (send = false) => {
    state.auth = new URL(graph.login(send)).searchParams
    await graph.callback('code',state.auth.get('state')!)
  }
  return { graph, state, connect }
}

test('configuration and OAuth callback fail closed, PKCE, owner and state checked', async () => {
  assert.equal(createGraph({}),null)
  assert.throws(()=>createGraph({...env,CAEIRO_TENANT_ID:'common'}))
  assert.throws(()=>createGraph({...env,CAEIRO_REDIRECT_URI:'http://insecure.invalid/callback'}))
  assert.throws(()=>createGraph({...env,CAEIRO_WEBHOOK_URL:'http://insecure.invalid/hook'}))
  const {graph,state,connect} = mock()
  await assert.rejects(graph.callback('wrong','missing'),/invalid_oauth_state/)
  state.otherUser = true
  await assert.rejects(connect(),authErr)
  assert.equal(graph.status().connected,false)
  state.otherUser = false
  await connect()
  assert.equal(state.auth.get('code_challenge_method'),'S256')
  assert.doesNotMatch(state.auth.get('scope')!,/ChatMessage.Send/)
  await assert.rejects(graph.callback('code',state.auth.get('state')!),/invalid_oauth_state/)
  assert.equal((await graph.send(chat,'hello')).status,'failed')
  assert.equal(state.posts,0)
})

test('SSO requires the Teams client, owner, tenant, audience, delegation, signature and lifetime',async () => {
  const {graph} = mock()
  assert.deepEqual(await graph.verifySso(jwt(sso)),{ tenant,owner })
  for (const changes of [{oid:peer},{aud:owner},{iss:'invalid'},{tid:peer},{exp:now-1},{azp:peer},
    {nbf:now+1000},{scp:'other'},{ver:'1.0'},{scp:''}])
    await assert.rejects(graph.verifySso(jwt({...sso,...changes})),authErr)
  await assert.rejects(graph.verifySso(jwt(sso).split('.').slice(0,2).join('.')+'.fake'),authErr)
})

test('refresh tokens encrypted, single-flight on restart, consent revocation drops cache',async () => {
  const tmp = mkdtempSync(join(tmpdir(),'caeiro-graph-'))
  try {
    const file = join(tmp,'refresh.enc')
    const opts = { CAEIRO_TOKEN_FILE:file, CAEIRO_TOKEN_KEY:randomBytes(32).toString('base64') }
    await mock(opts).connect()
    const encrypted = readFileSync(file)
    assert.equal(encrypted.includes('synthetic-refresh'),false)
    assert.equal(encrypted.includes('synthetic-access'),false)
    const {graph,state} = mock(opts)
    state.api = () => ok({value:[]})
    await Promise.all([graph.chats(),graph.chats()])
    assert.equal(state.refreshes,1)
    const original = readFileSync(file)
    const corrupt = Buffer.from(original)
    corrupt[28] ^= 1
    writeFileSync(file,corrupt)
    assert.throws(()=>mock(opts),/token_cache_invalid/)
    writeFileSync(file,original)
    const next = mock(opts)
    next.state.expired = true
    await assert.rejects(next.graph.chats(),/oauth_failed/)
    assert.equal(next.graph.status().connected,false)
    assert.equal(existsSync(file),false)
  } finally { rmSync(tmp,{recursive:true,force:true}) }
})

test('chat enumeration excludes meetings, membership includes every page and rejects guests',async () => {
  const {graph,state,connect} = mock()
  await connect()
  state.api = () => ok({value:[{chatType:'meeting',id:'a'},{chatType:'group',id:chat,topic:'North'}]})
  assert.deepEqual(await graph.chats(),[{id:chat,name:'North',kind:'group'}])
  state.api = () => ok({value:[{chatType:'oneOnOne',id:chat,members:[
    {userId:owner,displayName:'Owner'},{userId:peer,displayName:'Test'}]}]})
  assert.equal((await graph.chats())[0].name,'私聊 Test')
  const member = { '@odata.type':'#microsoft.graph.aadUserConversationMember',tenantId:tenant,roles:['owner'] }
  let guest = false
  state.api = url => !url.pathname.endsWith('/members') ? ok({id:chat,chatType:'group'}) :
    url.search ? ok({value:[{...member,userId:peer,roles:guest?['guest']:[]}]}) :
    ok({value:[{...member,userId:owner}],'@odata.nextLink':url.href+'?page=2'})
  const first = await graph.members(chat)
  assert.equal(first.internal,true)
  assert.deepEqual(first.ids,[owner,peer])
  guest = true
  const second = await graph.members(chat)
  assert.equal(second.internal,false)
  assert.notEqual(second.fingerprint,first.fingerprint)
  state.api = () => ok({id:chat,chatType:'meeting'})
  await assert.rejects(graph.members(chat),/unsupported_chat/)
})

test('poll verifies next links, deduplicates, orders, normalizes and hides deleted text',async () => {
  const {graph,state,connect} = mock()
  await connect()
  state.api = url => {
    if (!url.searchParams.has('page')) {
      assert.match(url.searchParams.get('$filter')!,/^lastModifiedDateTime gt /)
      assert.equal(url.searchParams.get('$orderby'),'lastModifiedDateTime desc')
      return ok({value:[raw('3',{deletedDateTime:'2026-01-22T00:00:00Z'}),raw('1')],
        '@odata.nextLink':'https://graph.microsoft.com/v1.0/chats/'+chat+'/messages?page=2'})
    }
    return ok({value:[raw('1'),raw('2',{from:{user:{id:owner}}}),raw('4',{from:{application:{}}})]})
  }
  const start = Date.now()
  const result = await graph.poll(chat,Date.parse(md)-1)
  assert.ok(result.watermark >= start)
  assert.deepEqual(result.messages.map(m=>m.id),['1','2','4','3'])
  assert.equal(result.messages[0].body,'A & B\n中文!')
  assert.equal(result.messages[1].fromSelf,true)
  assert.equal(result.messages[2].system,true)
  assert.equal(result.messages[3].deleted,true)
  assert.equal(result.messages[3].body,'')
  for (const next of ['https://invalid.example/v1.0/chats/'+chat+'/messages',
    'https://graph.microsoft.com/v1.0/chats/different/messages']) {
    state.api = () => ok({value:[],'@odata.nextLink':next})
    await assert.rejects(graph.poll(chat,0),/invalid_next_link/)
  }
  state.api = url => ok({value:[],'@odata.nextLink':url.href})
  await assert.rejects(graph.poll(chat,0),/pagination_incomplete/)
  state.api = () => ok(raw('3'))
  await assert.rejects(graph.get(chat,'9'),/message_mismatch/)
  assert.equal((await graph.get(chat,'3')).id,'3')
})

test('send distinguishes 201, 429, rejection and unknown without replay',async () => {
  const {graph,state,connect} = mock()
  await connect(true)
  assert.equal(graph.status().canSend,true)
  assert.match(state.auth.get('scope')!,/ChatMessage.Send/)
  state.api = (_,init) => {
    assert.deepEqual(JSON.parse(String(init.body)),{body:{contentType:'text',content:'hello'}})
    return ok({id:'m1'},201)
  }
  assert.deepEqual(await graph.send(chat,'hello'),{status:'sent',id:'m1'})
  state.api = () => new Response('',{status:429,headers:{'retry-after':'57'}})
  assert.deepEqual(await graph.send(chat,'hello'),{status:'retry',reason:'throttled',retryAfter:57})
  for (const [status,expected] of [[403,'failed'],[408,'unknown'],[503,'unknown'],[201,'unknown']] as const) {
    state.api = () => ok({},status)
    assert.equal((await graph.send(chat,'hello')).status,expected)
  }
  state.api = () => {throw new Error('network')}
  assert.equal((await graph.send(chat,'hello')).status,'unknown')
  assert.equal(state.posts,7)
})

test('incomplete second page preserves the old checkpoint, later edits supersede old bodies',async () => {
  const {graph,state,connect} = mock()
  await connect()
  let unavailable = true
  const since = Date.parse(md)-1
  state.api = url => {
    if (!url.searchParams.has('cursor')) {
      assert.equal(url.searchParams.get('$filter'),'lastModifiedDateTime gt '+new Date(since).toISOString())
      return ok({value:[raw('same')],'@odata.nextLink':url.href+'&cursor=2'})
    }
    if (unavailable) return new Response(null,{status:503})
    return ok({value:[raw('same',{etag:'v2',lastModifiedDateTime:'2026-01-21T01:00:00Z',
      body:{contentType:'text',content:'edited'}})]})
  }
  await assert.rejects(graph.poll(chat,since),/graph_http_503/)
  unavailable = false
  const result = await graph.poll(chat,since)
  assert.equal(result.messages.length,1)
  assert.equal(result.messages[0].body,'edited')
  assert.equal(result.messages[0].etag,'v2')
})

test('subscription lifecycle authenticates notifications, renews twice and removes local access',async () => {
  const {graph,state,connect} = mock()
  await connect()
  let secret = '', patches = 0
  state.api = (_,init) => {
    if (init.method === 'GET') return ok({value:[]})
    if (init.method === 'DELETE') return new Response(null,{status:204})
    const data = JSON.parse(String(init.body))
    if (init.method === 'POST') {
      assert.equal(data.lifecycleNotificationUrl,env.CAEIRO_WEBHOOK_URL)
      assert.equal(data.resource,'/chats/'+chat+'/messages')
      secret = data.clientState
    }
    if (init.method === 'PATCH') patches++
    return ok({id:'sub',expirationDateTime:data.expirationDateTime})
  }
  assert.equal((await graph.subscriptions([chat]))[0].chat,chat)
  const valid = {tenantId:tenant,subscriptionId:'sub',clientState:secret,changeType:'updated',
    resource:"chats('"+chat+"')/messages('abc')",resourceData:{id:'abc'}}
  assert.deepEqual(graph.notify({value:[valid,valid]}),[chat])
  const hints: Change[] = []
  graph.notify({value:[{...valid,changeType:'deleted'},{...valid,clientState:'bad'}]},hints)
  assert.deepEqual(hints,[{chat,id:'abc',change:'deleted'}])
  for (const invalid of [{tenantId:peer},{subscriptionId:'bad'},{clientState:'bad'},
    {resource:'chats/wrong/messages/abc'},{resourceData:{id:'other'}}])
    assert.deepEqual(graph.notify({value:[{...valid,...invalid}]}),[])
  for (let i=0;i<2;i++) {
    graph.notify({value:[{...valid,lifecycleEvent:'reauthorizationRequired'}]})
    await graph.subscriptions([chat])
  }
  assert.equal(patches,2)
  graph.notify({value:[{...valid,lifecycleEvent:'subscriptionRemoved'}]})
  await graph.subscriptions([chat])
  assert.equal(state.posts,2)
  await graph.subscriptions([])
  assert.deepEqual(graph.notify({value:[valid]}),[])
  await graph.logout()
  assert.equal(graph.status().connected,false)
})
