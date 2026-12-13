import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { root, Engine, InputError } from './engine.ts'
import { Service } from './service.ts'
import { createGraph, GraphError } from './graph/index.ts'

async function payload(req:IncomingMessage) {
  if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')
    throw new InputError('仅支持 JSON')
  const chunks:Buffer[]=[]
  let bytes=0
  for await(const chunk of req){
    bytes+=chunk.length
    if(bytes>512_000)throw new InputError('请求过大')
    chunks.push(chunk)
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}
  catch{throw new InputError('JSON 格式错误')}
}
function reply(res:ServerResponse,status:number,body:unknown,type='application/json'){
  res.setHeader('Content-Type',type+'; charset=utf-8')
  res.writeHead(status)
  res.end(type==='application/json'?JSON.stringify(body):body)
}

export async function start(mode:'demo'|'live',port=8787,dbPath?:string) {
  if(!['demo','live'].includes(mode) || !Number.isInteger(port) || port<0 || port>65535)throw new Error('启动参数无效')
  const live=mode==='live'
  const graph=live?createGraph():null
  if(live && !graph)throw new Error('正式模式需要完整的 Caeiro 租户与应用配置。参见 docs/graph-setup.md')
  const endpoint=live && process.env.CAEIRO_PUBLIC_ORIGIN?new URL(process.env.CAEIRO_PUBLIC_ORIGIN):null
  if(endpoint && (endpoint.protocol!=='https:' || endpoint.pathname!=='/' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password))
    throw new Error('CAEIRO_PUBLIC_ORIGIN 必须是独立的 HTTPS 源')
  const redirect=live?new URL(process.env.CAEIRO_REDIRECT_URI!).pathname:null
  const hook=live && process.env.CAEIRO_WEBHOOK_URL?new URL(process.env.CAEIRO_WEBHOOK_URL).pathname:null
  if(live && (redirect===hook || [redirect,hook].some(p=>p && (p==='/'||p.startsWith('/api/')))))throw new Error('回调路径不能与控制接口重叠')
  const assets=new Map<string,[string,Buffer]>()
  for(const name of ['index.html','app.css','app.js','privacy.html','terms.html']){
    const ext=name.split('.').at(-1)
    assets.set('/'+name,[ext==='js'?'text/javascript':ext==='css'?'text/css':'text/html',readFileSync(join(root,'tab/dist',name))])
  }
  const ident=graph?.status()
  const path=dbPath??process.env.CAEIRO_DATABASE??join(root,'data',mode+'.sqlite')
  const engine=new Engine(path,mode,ident?.tenant??'demo',ident?.owner??'owner')
  const app=new Service(engine,graph)
  const secret=randomBytes(32).toString('base64url')
  let localOrigin=''
  let ready=false
  async function handle(req:IncomingMessage,res:ServerResponse) {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://teams.microsoft.com https://*.teams.microsoft.com https://*.cloud.microsoft https://*.office.com https://*.microsoft365.com")
    if(!ready)return reply(res,503,{error:'正在启动'})
    const host=req.headers.host
    const allowed=[localOrigin,localOrigin.replace('127.0.0.1','localhost'),endpoint?.origin]
    if(!allowed.some(addr=>addr && new URL(addr).host===host) || (req.headers.origin && !allowed.includes(req.headers.origin)))
      return reply(res,403,{error:'来源不受信任'})
    const url=new URL(req.url||'/',localOrigin)
    const where=url.pathname
    if(req.method==='GET'){
      const asset=assets.get(where==='/'?'/index.html':where)
      if(asset)return reply(res,200,asset[1],asset[0])
      if(graph && where===redirect){
        await graph.callback(url.searchParams.get('code')??'',url.searchParams.get('state')??'')
        void app.sync!.all().catch(()=>undefined)
        return reply(res,200,'Caeiro 已连接。可关闭本页并返回个人工作台。','text/plain')
      }
    }
    if(graph && where===hook && req.method==='POST'){
      const validation=url.searchParams.get('validationToken')
      if(validation)return reply(res,200,validation,'text/plain')
      await app.sync!.notify(await payload(req))
      return reply(res,202,{})
    }
    if(!where.startsWith('/api/'))return reply(res,404,{error:'不存在'})
    const auth=req.headers.authorization
    const token=auth?.startsWith('Bearer ')?auth.slice(7):''
    const local=!req.headers.forwarded && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host']
      && (host===new URL(localOrigin).host || host===new URL(localOrigin).host.replace('127.0.0.1','localhost'))
    if(!(local && Buffer.byteLength(token)===secret.length && timingSafeEqual(Buffer.from(token),Buffer.from(secret)))){
      if(!graph||!token)return reply(res,401,{error:'请用本机启动链接或 Teams SSO 登录'})
      await graph.verifySso(token)
    }
    if(req.method==='GET' && where==='/api/state')return reply(res,200,await app.state())
    if(req.method==='GET' && where==='/api/chats')return reply(res,200,graph?await graph.chats():[])
    if(req.method==='POST' && where==='/api/login' && graph){
      const args=await payload(req)
      return reply(res,200,{url:graph.login(args.send===true)})
    }
    if(req.method==='POST' && where==='/api/action')return reply(res,200,await app.action(await payload(req)))
    return reply(res,404,{error:'未知接口'})
  }
  const server=createServer({requestTimeout:30_000,headersTimeout:10_000},(req,res)=>{
    void handle(req,res).catch(e=>{
      if(res.headersSent)return res.end()
      if(e instanceof InputError)return reply(res,409,{error:e.message})
      if(e instanceof GraphError)return reply(res,e.status>=400 && e.status<=599?e.status:400,{error:'Microsoft 连接异常：'+e.code})
      return reply(res,500,{error:'服务异常，请检查组件状态'})
    })
  })
  try {
    await new Promise<void>((done,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',done)})
    const address=server.address()
    if(!address || typeof address==='string')throw new Error('未能绑定端口')
    localOrigin='http://127.0.0.1:'+address.port
    await app.start()
    ready=true
  }catch(e){app.close();server.close();throw e}
  return {origin:localOrigin,url:localOrigin+'/#token='+secret,service:app,
    close(){ready=false;server.close();server.closeAllConnections();app.close()}}
}

if(import.meta.main){
  const mode=process.argv[2]??'demo'
  if(mode!=='demo'&&mode!=='live')throw new Error('部署模式必须是 demo 或 live')
  const runtime=await start(mode,Number(process.env.CAEIRO_PORT??8787))
  console.log('Caeiro 1.0 · '+(mode==='demo'?'本机演示，所有回执均为模拟':'正式模式，请核对工作账号'))
  console.log('请在本机浏览器打开以下个人链接。勿分享此临时登录凭据。')
  console.log(runtime.url)
  if(mode==='demo' && process.argv.includes('--open') && process.platform==='win32'){
    // Explicit, interactive demo launch only. Both the address and token are local.
    const exe=join(process.env.SystemRoot??'C:\\Windows','System32','rundll32.exe')
    const opener=spawn(exe,['url.dll,FileProtocolHandler',runtime.url],{windowsHide:true,stdio:'ignore'})
    opener.on('error',()=>console.error('如未能启动浏览器，请手动打开上方链接。'))
    opener.unref()
  }
  for(const sig of ['SIGTERM','SIGINT'] as const) process.once(sig,()=>runtime.close())
}
