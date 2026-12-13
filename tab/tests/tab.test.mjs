import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { canApprove, pending } from '../src/labels.ts';

const result=await build({
  stdin:{contents:"export { Inbox } from './src/inbox'; export * from './src/pages';",resolveDir:process.cwd()},
  bundle:true, platform:'node', format:'cjs', external:['react','react/jsx-runtime'], write:false
});
const module={exports:{}};
// Load this test's in-memory JSX bundle with the same React instance as SSR.
new Function('module','exports','require',result.outputFiles[0].text)(module,module.exports,createRequire(import.meta.url));
const {Inbox,Memory,Chats,Status,Jobs}=module.exports;

const fixture={
  mode:'demo',paused:false,graph:{connected:false,canSend:false},
  events:[{id:6,chat:'1',body:'<script>alert("payload")</script>',author:'林晓',intent:'answer',route:'draft',time:1000,
    draft:'模拟草稿',evidence:['记录 v1'],version:1}],
  chats:[{id:'1',name:'内部评审小组',project:'north',level:1,mode:'draft',internal:true,healthy:true}],
  tickets:[],facts:[],audit:[],components:[]
};
function render(component,data=fixture,overrides={}) {
  return renderToStaticMarkup(createElement(component,{data,...overrides}));
}
test('standalone demo identifies local action, renders evidence and escapes raw input',()=>{
  const html=render(Inbox);
  assert.match(html,/批准模拟发送/);
  assert.match(html,/记录 v1/);
  assert.match(html,/&lt;script&gt;/);
  assert.doesNotMatch(html,/<script>/);
});
test('live inbox hides chat name and message until explicit selection',()=>{
  const data={...fixture,mode:'live'};
  assert.doesNotMatch(render(Inbox,data),/内部评审小组|模拟草稿|payload/);
  assert.match(render(Inbox,data,{entryId:6}),/未授权发件/);
});
test('only eligible drafts can be approved',()=>{
  const [entry]=fixture.events;
  const live={...fixture,mode:'live',graph:{connected:true,canSend:true}};
  assert.equal(canApprove(live,entry),true);
  assert.equal(canApprove({...live,paused:true},entry),false);
  assert.equal(canApprove({...live,graph:{canSend:false}},entry),false);
  assert.equal(canApprove({...live,chats:[{...live.chats[0],healthy:false}]},entry),false);
  for(const route of ['stale','unknown','queued','sending','takeover','review'])
    assert.equal(canApprove(live,{...entry,route}),false);
  assert.equal(pending({...entry,route:'unknown'}),true);
});
test('unknown receipts require reconciliation and stale messages cannot be sent',()=>{
  const markup=route=>render(Inbox,{...fixture,events:[{...fixture.events[0],route}]});
  assert.match(markup('unknown'),/已送达/);
  assert.match(markup('unknown'),/未送达/);
  assert.doesNotMatch(markup('unknown'),/批准模拟发送/);
  assert.doesNotMatch(markup('stale'),/模拟草稿|记录 v1|批准模拟发送/);
});
test('empty configured accounts still expose management actions',()=>{
  const empty={...fixture,chats:[],events:[]};
  assert.match(render(Chats,empty),/添加聊天/);
  assert.match(render(Memory,empty),/新增记忆/);
  assert.match(render(Status,empty),/暂无记录/);
  assert.match(render(Jobs,empty),/还没有工单/);
});
