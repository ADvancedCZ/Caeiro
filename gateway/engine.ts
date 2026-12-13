import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {existsSync, mkdirSync} from 'node:fs'
import {dirname, resolve} from 'node:path'

export const root = fileURLToPath(new URL('../',import.meta.url))
export class InputError extends Error {}
type Request = {resolve:(v:any)=>void, reject:(err:Error)=>void}

export class Engine {
  #child: ChildProcessWithoutNullStreams
  #queue: Request[]=[]
  #dead=false
  constructor(file:string, mode:'live'|'demo', tenant:string, owner:string){
    const exe=process.platform==='win32'?'caeiro.exe':'caeiro'
    const bin=process.env.CAEIRO_ENGINE || ['bin','target/debug','target/release']
      .map(folder=>resolve(root,folder,exe)).find(path=>existsSync(path))
    if(!bin || !existsSync(bin))throw new Error('请先编译 Caeiro Rust 服务或设置 CAEIRO_ENGINE')
    if(file!==':memory:')mkdirSync(dirname(resolve(file)),{recursive:true,mode:0o700})
    const env: NodeJS.ProcessEnv = {}
    for(const name of ['SystemRoot','WINDIR','TEMP','TMP','HOME','LANG','PATH']) if(process.env[name])env[name]=process.env[name]
    this.#child=spawn(bin,['--engine',file,mode,tenant,owner],{env,windowsHide:true,stdio:'pipe'})
    const stop=()=>{
      this.#dead=true
      for(const job of this.#queue.splice(0))job.reject(new Error('数据库进程不可用，请核对账号、数据库和运行日志'))
    }
    this.#child.on('error',stop)
    this.#child.once('close',stop)
    this.#child.stdin.on('error',stop)
    this.#child.stderr.on('data',()=>console.error('Rust 服务异常，请检查数据库和运行参数'))
    createInterface({input:this.#child.stdout,crlfDelay:Infinity}).on('line',line=>{
      const pending=this.#queue.shift()
      if(!pending)return
      try{
        const msg=JSON.parse(line)
        if(msg.error)pending.reject(new InputError(msg.error))
        else pending.resolve(msg.data)
      }catch{pending.reject(new Error('服务响应异常'))}
    })
  }
  call(v:any,now=Date.now()):Promise<any>{
    if(this.#dead || this.#queue.length>500)return Promise.reject(new Error('数据库不可用或积压过多'))
    const input=JSON.stringify({...v,now})+'\n'
    return new Promise((resolve,reject)=>{
      this.#queue.push({resolve,reject})
      this.#child.stdin.write(input)
    })
  }
  close(){
    this.#dead=true
    this.#child.stdin.end()
  }
}
