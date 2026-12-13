// Exercise the shipped entrypoint from a path with no working tree or node_modules.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
const cwd=fileURLToPath(new URL('../',import.meta.url))
const env={...process.env,CAEIRO_PORT:'0',CAEIRO_DATABASE:':memory:'}
delete env.CAEIRO_ENGINE
const child=spawn(process.execPath,['gateway/server.ts','demo'],{cwd,windowsHide:true,env,stdio:['ignore','pipe','inherit']})
const ended=once(child,'exit')
const timeout=setTimeout(()=>{child.kill();process.exitCode=1},15_000)
try {
  let link
  for await (const line of createInterface({input:child.stdout})) {
    if(line.startsWith('http://127.0.0.1:')){link=new URL(line);break}
  }
  assert.ok(link)
  const headers={authorization:'Bearer '+new URLSearchParams(link.hash.slice(1)).get('token'),'content-type':'application/json'}
  for (const asset of ['/','/app.js','/app.css','/terms.html','/privacy.html']) {
    const response=await fetch(link.origin+asset)
    assert.ok(response.ok && (await response.text()).length>100)
  }
  const state=await (await fetch(link.origin+'/api/state',{headers})).json()
  assert.equal(state.mode,'demo')
  assert.equal(state.events.length,5)
  assert.equal(state.tickets[0].state,'done')
  const event=state.events.find(row=>row.route==='draft' && row.chat==='project')
  const body=JSON.stringify({op:'approve',id:event.id,version:event.version})
  const after=await (await fetch(link.origin+'/api/action',{method:'POST',headers,body})).json()
  assert.equal(after.events.find(row=>row.id===event.id).route,'sent')
  assert.equal(after.graph.connected,false)
  console.log('Verified gateway startup, all assets, 5 events, worker, owner approval and simulated receipt.')
} finally {
  clearTimeout(timeout)
  if(child.exitCode===null && !child.signalCode)child.kill()
  await ended
}
