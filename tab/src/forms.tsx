import { useEffect, useState, type ReactNode } from 'react';
import { availableChats, login } from './api';
import type { Overlay } from './context';
import type { Action, State, Chat, GraphChat, Mode, Fact, Kind, Entry, Submit } from './types';
import { modes, kinds, chatName } from './labels';
import { Dialog } from './ui';

const hours = Array.from({length:24},(_,i)=><option key={i} value={i}>{String(i).padStart(2,'0')}:00</option>);
const levels = ['L0 · 可批准对外','L1 · 内部','L2 · 项目受限','L3 · 特定人员'];
const input = (form:FormData,key:string) => String(form.get(key)??'').trim();
type Builder = (f:FormData)=>Action;

function Fields({children,label,build,send,danger=false,disabled=false}:{
  children:ReactNode; label:string; build:Builder; send:Submit; danger?:boolean; disabled?:boolean
}) {
  return <form onSubmit={e=>{
    e.preventDefault();
    if (!disabled) void send(build(new FormData(e.currentTarget)));
  }}>
    {children}
    <div className="actions"><button className={danger?'destructive':'primary'} disabled={disabled} type="submit">{label}</button></div>
  </form>;
}
type EditorProps = { data:State; send:Submit };

function ChatEditor({data,send,chat}:EditorProps&{chat?:Chat}) {
  const [list,setList]=useState<GraphChat[]>([]);
  const [listError,setListError]=useState('');
  const [id,setId]=useState(chat?.id||'');
  const [name,setName]=useState(chat?.name||'');
  const [internal,setInternal]=useState(data.mode==='live'||!!chat?.internal);
  const [level,setLevel]=useState(chat?.level??0);
  const [mode,setMode]=useState<Mode>(chat?.mode??'observe');
  const selectChat = !chat && data.mode==='live';
  useEffect(()=>{
    if (!selectChat) return;
    let current=true;
    availableChats().then(chats=>{
      if(!current) return;
      const fresh=chats.filter(c=>!data.chats.some(existing=>existing.id===c.id));
      setList(fresh);
      if (!fresh.length) setListError('没有可新增的聊天。');
    }).catch(()=>{ if(current) setListError('获取聊天列表失败，请检查 Graph 授权。'); });
    return ()=>{current=false;};
  },[selectChat]);
  return <Fields label="保存聊天设置" disabled={!id.trim()||!name.trim()} send={send}
      build={f=>({op:'chat',id:id.trim(),name:name.trim(),version:chat?.version??0,project:input(f,'project'),
        level,mode,internal,learn:f.has('learn'),work:f.has('work'),quietStart:Number(f.get('start')),quietEnd:Number(f.get('end'))})}>
    {selectChat&&<label>选择已有 Teams 聊天
      <select value={id} required onChange={e=>{setId(e.target.value);setName((list.find(c=>c.id===e.target.value)?.name??'').slice(0,100));}}>
        <option value="">{listError || (list.length?'选择聊天':'正在获取列表…')}</option>
        {list.map(c=><option value={c.id} key={c.id}>{c.name} · {c.kind} · {c.id.slice(-12)}</option>)}
      </select>
    </label>}
    {!chat && !selectChat && <label>模拟聊天 ID<input value={id} required maxLength={100} placeholder="例如 demo-studio" onChange={e=>setId(e.target.value)}/></label>}
    <div className="columns">
      <label>显示名称<input value={name} required maxLength={100} onChange={e=>setName(e.target.value)}/></label>
      <label>所属项目<input name="project" defaultValue={chat?.project} required maxLength={100} list="projects"/></label>
      <datalist id="projects">{Array.from(new Set(data.chats.map(c=>c.project))).map(p=><option key={p} value={p}/>)}</datalist>
    </div>
    {data.mode==='live'?<p className="sub">正式环境仅接入已核验的组织内部聊天。成员范围由 Graph 复核。</p>:
    <label className="check"><input type="checkbox" checked={internal} onChange={e=>{
      setInternal(e.target.checked); if(!e.target.checked){setLevel(0);if(mode==='auto')setMode('draft');}
    }}/>仅限组织内部成员</label>}
    <div className="columns">
      <label>处理方式<select value={mode} onChange={e=>setMode(e.target.value as Mode)}>
        {Object.entries(modes).map(([key,text])=><option value={key} disabled={!internal&&key==='auto'} key={key}>{text}</option>)}
      </select></label>
      <label>密级上限<select value={level} onChange={e=>setLevel(Number(e.target.value))}>
        {levels.map((text,i)=><option key={i} value={i} disabled={!internal&&i>0}>{text}</option>)}
      </select></label>
    </div>
    {mode==='auto'&&<div className="alert">
      <p>仅限内部例行问答，受总开关限制。单个场景最近 100 条至少 95 条未修改即批准才可自动回复。当前单场景最多评审 {chat?.samples??0} 条，{chat?.autoReady?'有场景已达标。':'仍需本人确认。'}</p>
      <label className="check"><input required type="checkbox"/>我允许符合上述条件的回复自动发送</label>
    </div>}
    <div className="choices">
      <label className="check"><input type="checkbox" name="learn" defaultChecked={chat?.learn}/>允许提取候选记忆</label>
      <label className="check"><input type="checkbox" name="work" disabled={!internal} defaultChecked={chat?.work}/>允许执行任务</label>
    </div>
    <div className="columns">
      <label>静默开始<select name="start" defaultValue={chat?.quietStart??22}>{hours}</select></label>
      <label>静默结束<select name="end" defaultValue={chat?.quietEnd??8}>{hours}</select></label>
    </div>
    <p className="sub">静默采用服务主机本地时间。开始与结束相同即全天不静默。调整策略可能使旧草稿或授权失效。</p>
  </Fields>;
}

function dateInput(ms:number) {
  return new Date(ms-new Date(ms).getTimezoneOffset()*60_000).toISOString().slice(0,16);
}
function FactEditor({data,send,fact,source}:EditorProps&{fact?:Fact;source?:Entry}) {
  const origin=data.chats.find(c=>c.id===source?.chat);
  const projects=Array.from(new Set(data.chats.map(c=>c.project)));
  const [project,setProject]=useState(fact?.project??origin?.project??projects[0]??'');
  const [level,setLevel]=useState(fact?.level??origin?.level??1);
  const [selected,setSelected]=useState(fact?.chats??(source?[source.chat]:[]));
  const recipients=data.chats.filter(c=>c.project===project);
  const allowed=(c:Chat)=> c.mode!=='off' && c.healthy && c.level>=level && (c.internal||level===0);
  const destinations=recipients.filter(c=>allowed(c)&&selected.includes(c.id));
  const sourceId=fact?.source??source?.id;
  return <Fields send={send} disabled={!destinations.length}
    label={fact?'确认修订和授权':'保存并授权'} build={f=>({
      op:'fact', id:fact?.id, rev:fact?.rev, source:sourceId,
      kind:input(f,'kind') as Kind, project, level, topic:input(f,'topic'), value:input(f,'value'),
      chats:destinations.map(c=>c.id),
      validUntil:input(f,'until')?new Date(input(f,'until')).getTime():undefined
    })}>
    {sourceId!=null&&<p className="sub">来源消息 #{sourceId}。仅保留必要的事实，原始消息不会复制到其他聊天。</p>}
    <div className="columns">
      <label>项目<select value={project} disabled={!!fact||!!source} onChange={e=>{setProject(e.target.value);setSelected([]);}}>
        {projects.map(p=><option key={p}>{p}</option>)}
      </select></label>
      <label>类型<select name="kind" defaultValue={fact?.kind??'fact'}>
        {Object.entries(kinds).map(([key,title])=><option key={key} value={key}>{title}</option>)}
      </select></label>
    </div>
    <p className="sub">助手人格和回复风格只供获准的模型任务参考，不改变安全规则，也不会改写固定模板。</p>
    <label>检索主题<input name="topic" maxLength={100} required defaultValue={fact?.topic} placeholder="例如 评审"/></label>
    <label>确认内容<textarea name="value" required maxLength={2000} rows={4} defaultValue={fact?.value??source?.body}/></label>
    <div className="columns">
      <label>密级<select value={level} onChange={e=>{setLevel(Number(e.target.value));setSelected([]);}}>
        {levels.map((label,i)=><option value={i} key={i}>{label}</option>)}
      </select></label>
      <label>截止时间（可选）<input type="datetime-local" name="until" defaultValue={fact?.validUntil?dateInput(fact.validUntil):''}/></label>
    </div>
    <h3>授权聊天</h3>
    <p className="sub">选中的聊天可在回复中使用此内容。变更密级或项目后请重新勾选。</p>
    <div className="choices">
      {recipients.map(c=><label key={c.id} className="check">
        <input type="checkbox" disabled={!allowed(c)} checked={allowed(c)&&selected.includes(c.id)}
          onChange={e=>setSelected(e.target.checked?[...selected,c.id]:selected.filter(id=>id!==c.id))}/>
        {c.name} · L{c.level} {!c.internal?' · 受限受众':''}{!allowed(c)?'（不可用）':''}
      </label>)}
      {!destinations.length&&<p className="sub">请至少勾选一个已同步、密级匹配的聊天。</p>}
    </div>
    {(destinations.length>1 || destinations.some(c=>!c.internal || (sourceId!=null && c.id!==data.events.find(e=>e.id===sourceId)?.chat))) &&
      <label className="check alert" key={destinations.map(c=>c.id).join(',')}><input type="checkbox" required/>已确认授权范围，允许向以上聊天披露此内容</label>}
  </Fields>;
}

function Inject({data,send}:EditorProps) {
  const chats=data.chats.filter(c=>c.mode!=='off');
  const [body,setBody]=useState('');
  return <Fields send={send} label="提交模拟消息" disabled={!chats.length||!body.trim()}
    build={f=>({op:'inject',body:body.trim(),chat:input(f,'chat'),author:input(f,'author')})}>
    <p className="sub">消息会写入本机演示库，不会联系真实聊天。</p>
    <label>目标聊天<select name="chat" required>{chats.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}</select></label>
    <label>模拟发言人<input name="author" maxLength={100} required defaultValue="许言"/></label>
    <label>消息内容<textarea value={body} required maxLength={2000} rows={4} onChange={e=>setBody(e.target.value)}/></label>
    <div className="row wrap presets">
      {['评审几点开始？','帮忙核对验收记录','查询 Clade 项目进度'].map(s=>
        <button key={s} type="button" onClick={()=>setBody(s)}>{s}</button>)}
    </div>
  </Fields>;
}

function Auth({send,close}:{send:boolean;close:()=>void}) {
  const [error,setError]=useState('');
  const [waiting,setWaiting]=useState(false);
  return <>
    <p>{send?'将向 Microsoft 请求 ChatMessage.Send 委托权限，允许以你本人的身份发消息。请先核对已启用自动回复的聊天。':'将向 Microsoft 请求委托读取权限。它覆盖本人可读的聊天，服务只监控你选择的聊天。'}</p>
    <p className="sub">请在 Microsoft 登录页完成授权。返回后可刷新工作台查看连接结果。</p>
    {error&&<p className="alert" role="alert">{error}</p>}
    <div className="actions"><button className="primary" disabled={waiting} onClick={()=>{
      setWaiting(true);
      login(send).then(close).catch(err=>{setWaiting(false);setError(err.message);});
    }}>前往 Microsoft 授权</button></div>
  </>;
}

export function Editor({modal,data,send,busy,error,close}:EditorProps&{
  modal:Overlay; busy:boolean; error:string; close:()=>void
}) {
  let title:string;
  let content:ReactNode;
  switch(modal.kind) {
    case 'confirm':
      title=modal.title;
      content=<><div>{modal.text}</div><div className="actions">
        <button onClick={close}>取消</button>
        <button className={modal.danger?'destructive':'primary'} onClick={()=>send(modal.action)}>{modal.commit}</button>
      </div></>;
      break;
    case 'auth':
      title=modal.send?'授权本人代发':'连接 Teams';
      content=<Auth send={modal.send} close={close}/>;
      break;
    case 'chat':
      title=modal.chat?'聊天设置':'添加聊天';
      content=<ChatEditor data={data} send={send} chat={modal.chat}/>;
      break;
    case 'fact':
      title=modal.fact?'修订记忆与披露范围':modal.source?'从消息提取记忆':'新增记忆';
      content=<FactEditor data={data} send={send} fact={modal.fact} source={modal.source}/>;
      break;
    case 'inject':
      title='模拟收到消息';
      content=<Inject data={data} send={send}/>;
      break;
    case 'edit':
      title='编辑回复草稿';
      content=<Fields label="保存为新草稿" send={send} build={f=>({op:'edit',id:modal.event.id,version:modal.event.version,body:input(f,'body')})}>
        <p>目标聊天　{chatName(data,modal.event.chat)}</p>
        <label>回复内容<textarea name="body" required defaultValue={modal.event.draft?.replace(/\s*（AI 助手回复）\s*$/,'')} maxLength={2000} rows={6}/></label>
        <p className="sub">保存后需重新审阅，不会立即发送。服务会添加 AI 助手标记。</p>
      </Fields>;
      break;
    case 'propose':
      title='提议 Clade 项目记忆';
      content=<Fields label="批准提交提议" send={send} build={f=>({op:'propose',id:modal.ticket.id,text:input(f,'text')})}>
        <p>工单 #{modal.ticket.id} · {chatName(data,modal.ticket.chat)}</p>
        <label>已脱敏的项目经验<textarea name="text" required maxLength={2000} rows={4}/></label>
        <label className="check"><input required type="checkbox"/>已确认不包含聊天原文、个人资料、凭据或未公开信息，允许向此项目提议。</label>
      </Fields>;
      break;
  }
  return <Dialog title={title} close={()=>{if(!busy) close();}}>
    {error&&<p className="alert" role="alert">{error}</p>}
    <fieldset disabled={busy}>{content}</fieldset>
  </Dialog>;
}
