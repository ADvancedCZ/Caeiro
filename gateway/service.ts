import { randomUUID, createHash } from 'node:crypto'
import { Engine, InputError } from './engine.ts'
import { type Graph } from './graph/index.ts'
import { Sync } from './sync.ts'
import { readClade, proposeClade, verifyClade } from './clade/index.ts'
import { modelConfig, generate } from './model.ts'

const allowed=new Set(['pause','chat','approve','edit','takeover','reject','resolve','fact','forget','cancel','retry','inject'])
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const component=(name:string,state:string,detail:string)=>({name,state,detail})
const errorCode=(err:unknown)=>err instanceof Error && /^(CLADE|MODEL)_[A-Z_]+$/.test(err.message)?err.message:'UNAVAILABLE'

export class Service {
  engine:Engine
  graph:Graph|null
  sync:Sync|null
  demo:boolean
  #workers=0
  #dispatching=false
  #stopping=false
  #lastTick=0
  #lastError=0
  #timers:NodeJS.Timeout[]=[]
  constructor(engine:Engine, graph:Graph|null) {
    this.engine=engine
    this.graph=graph
    this.demo=!graph
    this.sync=graph?new Sync(graph,value=>engine.call(value)):null
  }
  options(){
    return {hour:new Date().getHours(),canSend:this.demo || this.graph!.status().canSend,
      auto:this.demo || (this.graph!.status().canSend && process.env.CAEIRO_AUTO==='1'),
      ...(this.demo ? {model:false,modelLevel:0}:modelConfig())}
  }
  ref(job:any){
    const identity=this.graph?.status()
    return {tenant:identity?.tenant??'demo',owner:identity?.owner??'owner',chat:job.chat,project:job.project,ticket:job.ticket}
  }
  async state(){
    const data=await this.engine.call({op:'state'})
    const graph=this.graph?.status()??{connected:false,canSend:false,tenant:'demo',owner:'owner'}
    const options=this.options()
    const enabled=data.chats.filter((c:any)=>c.mode!=='off')
    const failed=enabled.filter((c:any)=>!c.healthy).length
    const queued=data.tickets.filter((t:any)=>['queued','running'].includes(t.state)).length
    const blocked=data.tickets.filter((t:any)=>t.state==='blocked').length
    const unknown=data.events.filter((e:any)=>e.route==='unknown').length
    const out=data.events.filter((e:any)=>e.route==='queued').length
    const stale=Date.now()-this.#lastError<60_000 || Date.now()-this.#lastTick>15000
    const components=[
      component('Microsoft Graph',this.demo?'demo':graph.connected?'connected':'disconnected',this.sync?.summary()??'演示数据独立存储，无外部网络请求'),
      component('Collector',failed?'warning':enabled.length?'running':'idle',enabled.length+' 个监控聊天，'+failed+' 个等待同步'),
      component('Classifier',options.model?'ready':'local',options.model?'规则与授权模型，最高 L'+options.modelLevel:'本地规则与中英文词法检索'),
      component('Router / Worker',blocked?'blocked':stale?'warning':'running',queued+' 项处理中，'+blocked+' 项受阻'),
      component('Memory','ready',data.facts.length+' 条记忆及候选，SQLite 持久化'),
      component('Clade',this.demo?'demo':process.env.CAEIRO_CLADE_CONFIG?'ready':'off',this.demo?'仅模拟项目状态，不调用 CLI':'每个任务单独核验绑定与版本'),
      component('Outbox',data.paused?'paused':unknown?'warning':options.canSend?'ready':'disabled',
         out+' 条待发，'+unknown+' 条待对账。'+(options.auto?'仅达标场景可自动回复':'自动代发关闭')),
      component('Caeiro',stale?'warning':'running',this.#lastTick?'上次调度 '+new Date(this.#lastTick).toLocaleTimeString('zh-CN'):'正在启动')
    ]
    return {...data,components,graph}
  }
  async action(v:any){
    if(!v || typeof v!=='object' || typeof v.op!=='string')throw new InputError('请求格式错误')
    if(v.op==='logout'){
      await this.engine.call({op:'pause',paused:true})
      for(const c of await this.engine.call({op:'_config'})) await this.engine.call({op:'_fail',chat:c.id,revoked:true})
      await this.graph?.logout()
    }else if(v.op==='sync'){
      if(this.sync)await this.sync.all()
    }else if(v.op==='propose'){
      if(typeof v.text!=='string'||!v.text.trim())throw new InputError('提议不能为空')
      if(this.sync){
        const state=await this.state()
        const task=state.tickets.find((t:any)=>t.id===v.id)
        if(!task || !await this.sync.one(task.chat))throw new InputError('任务无法核验')
      }
      const job=await this.engine.call({op:'_proposal',id:v.id,text:v.text})
      try{
        if(this.graph)await proposeClade(this.ref(job),job.digest,{requestId:'caeiro-propose-'+job.ticket,text:v.text.trim()},{ownerApproved:true})
        await this.engine.call({op:'_result',id:v.id,state:'submitted'})
      }catch(e){
        const code=errorCode(e)
        const denied=['CLADE_APPROVAL_REQUIRED','CLADE_STALE','CLADE_CONFIG','CLADE_BINDING'].includes(code)
        await this.engine.call({op:'_result',id:v.id,state:denied?'denied':'unknown'})
        throw new InputError('项目提议未确认，请检查 Clade 状态。'+code)
      }
    }else{
      if(!allowed.has(v.op)) throw new InputError('不支持的操作')
      if(v.op==='chat' && this.graph){
        v.fingerprint=''
        if(v.mode!=='off'){
          const target=await this.graph.members(v.id)
          if(!target.internal)throw new InputError('仅允许本组织已确认的成员')
          v.fingerprint=target.fingerprint
          v.internal=true
        }
      }
      await this.engine.call({...v,...this.options()})
      if(v.op==='chat' && this.sync)void this.sync.all().catch(()=>{this.#lastError=Date.now()})
    }
    await this.tick()
    return this.state()
  }
  async worker(){
    if(this.#workers>=3 || this.#stopping)return
    this.#workers++
    try{
      const job=await this.engine.call({op:'_lease'})
      if(!job)return
      const cmd={op:'_finish',ticket:job.ticket,generation:job.generation}
      let result:any={}
      try{
        if(job.kind==='clade'){
          if(this.demo)result={summary:'演示运行处于活动状态，尚无发布证据。',digest:digest('demo-'+job.ticket)}
          else {
            const snap=await readClade(this.ref(job))
            result={summary:snap.summary,digest:snap.digest}
          }
        }else if(job.kind==='model'){
          const config=this.options()
          if(!config.model || job.level>config.modelLevel)throw new Error('MODEL_DISABLED')
          result=await generate({body:job.body,facts:job.facts,level:job.level})
        }
      }catch(e){result={error:errorCode(e)}}
      await this.engine.call({...cmd,...result})
    }finally{this.#workers--}
  }
  async deliver(){
    if(this.#dispatching || this.#stopping || !this.options().canSend)return
    this.#dispatching=true
    try{
      for(const task of await this.engine.call({op:'_pending'})){
        let verified=true
        if(this.sync){
          const upstream=new Map<string,string[]>()
          for(const source of task.upstream){
            const ids=upstream.get(source.chat)??[]
            ids.push(source.msg)
            upstream.set(source.chat,ids)
          }
          for(const [chat,ids] of upstream){
            if(!await this.sync.one(chat,ids)){verified=false;break}
          }
          if(verified && task.digest)verified=await verifyClade(this.ref(task),task.digest)
          if(verified)verified=await this.sync.one(task.chat,task.sources)
        }
        if(this.#stopping || !this.options().canSend)return
        const msg=await this.engine.call({op:'_claim',id:task.id,verified,...this.options()})
        if(!msg)continue
        const result=this.graph?await this.graph.send(msg.chat,msg.text).catch(()=>({status:'unknown'})):
           {status:'sent',id:'sim-'+randomUUID()}
        await this.engine.call({op:'_settle',id:task.id,status:result.status,receipt:'id' in result?result.id:undefined,
          retryAfter:'retryAfter' in result?result.retryAfter:undefined})
      }
    }finally{this.#dispatching=false}
  }
  async tick(){
    if(this.#stopping)return
    await this.engine.call({op:'_tick',...this.options()})
    this.#lastTick=Date.now()
    const jobs=Promise.all([this.worker(),this.deliver()])
    if(this.demo)await jobs
    else void jobs.catch(()=>{this.#lastError=Date.now()})
  }
  async start(){
    const days=Number(process.env.CAEIRO_RETENTION_DAYS??30)
    const purge=()=>this.engine.call({op:'_purge',days})
    await purge()
    if(this.graph){
      for(const row of await this.engine.call({op:'_config'}))await this.engine.call({op:'_fail',chat:row.id})
    }
    await this.tick()
    const run=(fn:()=>Promise<any>)=>()=>{void fn().catch(()=>{this.#lastError=Date.now()})}
    this.#timers.push(setInterval(run(()=>this.tick()),1000),setInterval(run(purge),3600_000))
    if(this.sync){
      const loop=run(async()=>{if(this.graph?.status().connected)await this.sync?.all()})
      loop()
      this.#timers.push(setInterval(loop,Math.max(15,Number(process.env.CAEIRO_POLL_SECONDS)||45)*1000))
    }
  }
  close(){
    this.#stopping=true
    this.#timers.forEach(clearInterval)
    this.engine.close()
  }
}
