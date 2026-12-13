import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { getState, prepareAuth, RequestError, update } from './api';
import type { Action, State } from './types';
import type { Overlay, Page, View } from './context';
import { Icon, Logo, type Glyph } from './ui';
import { Inbox } from './inbox';
import { Chats, Jobs, Memory, Status } from './pages';
import { Editor } from './forms';
import { pending } from './labels';
import './app.css';

const sections: { id:Page; name:string; glyph:Glyph; detail:string }[] = [
  {id:'desk',name:'消息工作台',glyph:'inbox',detail:''},
  {id:'chats',name:'聊天设置',glyph:'chat',detail:'选择监控范围，设置每个聊天的权限和静默时段。'},
  {id:'memory',name:'记忆库',glyph:'memory',detail:'每条记忆单独授权。项目相同的聊天不会自动共享。'},
  {id:'jobs',name:'工单',glyph:'jobs',detail:'查看请求、执行状态与结果。回复由消息工作台统一审阅。'},
  {id:'status',name:'组件状态',glyph:'pulse',detail:'下方是最近一次刷新时的服务状态和操作记录。'}
];
const errorMessage = (err:unknown) => err instanceof Error ? err.message : '连接失败，请重试。';
const authError = (err:unknown)=>err instanceof RequestError && [401,403].includes(err.status);

function App() {
  const [data,setData]=useState<State>();
  const [error,setError]=useState('');
  const [last,setLast]=useState(0);
  const [location,setLocation]=useState<{page:Page;event?:number}>({page:'desk'});
  const [overlay,setOverlay]=useState<Overlay>();
  const [busy,setBusy]=useState(false);
  const [feedback,setFeedback]=useState('');
  const [notice,setNotice]=useState('');
  const submitting=useRef(false);
  const fetching=useRef(false);
  const epoch=useRef(0);

  function install(snapshot:State) {
    setData(snapshot);
    setLast(Date.now());
    setError('');
  }
  function report(err:unknown) {
    setError(errorMessage(err));
    if(authError(err)) {setData(undefined);setOverlay(undefined);}
  }
  async function refresh() {
    if(fetching.current||submitting.current) return;
    fetching.current=true;
    const check=epoch.current;
    try {
      const snapshot=await getState();
      if(check===epoch.current) install(snapshot);
    } catch(err) {
      if(check===epoch.current) report(err);
    } finally {
      fetching.current=false;
    }
  }
  useEffect(()=>{void refresh();},[]);
  useEffect(()=>{
    if(!data) return;
    const poll=()=>{if(!document.hidden) void refresh();};
    const interval=window.setInterval(poll,8_000);
    document.addEventListener('visibilitychange',poll);
    return ()=>{window.clearInterval(interval);document.removeEventListener('visibilitychange',poll);};
  },[!!data]);
  useEffect(()=>{
    if (!notice) return;
    const t=window.setTimeout(()=>setNotice(''),2800);
    return ()=>window.clearTimeout(t);
  },[notice]);
  useEffect(()=>{
    if (!data || !overlay || busy) return;
    const event=overlay.kind==='edit' ? overlay.event :
      overlay.kind==='fact' ? overlay.source :
      overlay.kind==='confirm' && 'version' in overlay.action && overlay.action.op!=='chat' ? overlay.action : undefined;
    const changed=event && !data.events.some(e=>e.id===event.id&&e.version===event.version);
    const fact=overlay.kind==='fact' ? overlay.fact : undefined;
    const chat=overlay.kind==='chat' ? overlay.chat : undefined;
    if (changed || (fact&&!data.facts.some(f=>f.id===fact.id&&f.rev===fact.rev)) ||
        (chat&&!data.chats.some(c=>c.id===chat.id&&c.version===chat.version))) {
      setOverlay(undefined);
      setNotice('记录已变更或删除，请检查最新版本。');
    }
  },[data,overlay,busy]);

  async function send(action:Action) {
    if (submitting.current) return false;
    submitting.current=true;
    epoch.current++;
    setBusy(true);
    setFeedback('');
    try {
      const result=await update(action);
      install(result);
      setOverlay(undefined);
      if(action.op==='inject')setLocation({page:'desk',event:result.events[0]?.id});
      setNotice(action.op==='approve'?'批准已记录，请查看最新回执。':action.op==='sync'?'已更新同步状态。':'操作已保存。');
      return true;
    } catch(err) {
      const message=errorMessage(err);
      if(overlay) setFeedback(message);
      else setNotice(message);
      if(authError(err)) report(err);
      // Never resubmit a failed write. Re-read so a stale approval cannot update an unseen revision.
      else {
        try {install(await getState());}
        catch(failure){report(failure);}
      }
      return false;
    } finally {
      setBusy(false);
      submitting.current=false;
    }
  }

  if(!data) return <main className="welcome">
    <Logo/><h1>{error?'无法打开工作台':'正在验证身份…'}</h1>
    {error&&<><p role="alert">{error}</p><button onClick={()=>refresh()}>重新连接</button></>}
  </main>;
  const navigate=(page:Page,event?:number)=>setLocation({page,event});
  const open=(modal:Overlay)=>{setFeedback('');setOverlay(modal);};
  const view:View={data,busy,open,navigate};
  const page=location.page;
  const info=sections.find(s=>s.id===page)!;
  const demo=data.mode==='demo';
  const count=data.events.filter(pending).length;
  const monitor=data.chats.filter(c=>c.mode!=='off').length;
  const refreshed=new Date(last).toLocaleTimeString('zh-CN',{hour12:false});
  return <div className="layout">
    <aside className="sidebar">
      <Logo/>
      <nav aria-label="主导航">
        {sections.map(s=><button key={s.id} aria-current={s.id===page?'page':undefined} onClick={()=>navigate(s.id)}>
          <Icon name={s.glyph}/>{s.name}{s.id==='desk'&&count>0&&<b>{count}</b>}
        </button>)}
      </nav>
      <div className="profile">
        <p><i className={demo?'dot':'dot live'}/>{demo?'本机演示':'正式环境'}</p>
        <p>{demo?'模拟发送仅记录到本机':data.graph.connected?(data.graph.canSend?'Teams 已授权发件':'Teams 只读'):'Teams 未连接'}</p>
      </div>
    </aside>
    <main className="workspace">
      <header className="toolbar between wrap">
        <div>
          <h1>{info.name}</h1>
          <p className="sub">{page==='desk'? '监控 '+monitor+' 个聊天 · '+count+' 条待处理':info.detail}</p>
        </div>
        <div className="row wrap">
          <button className="tool" disabled={busy} title="刷新工作台" aria-label="刷新工作台" onClick={()=>refresh()}><Icon name="refresh"/></button>
          <button disabled={busy} onClick={()=>data.paused ? open({kind:'confirm',title:'恢复发送',text:demo?'恢复本机模拟发送。':'恢复后，符合条件的聊天可能自动发送消息。',commit:'确认恢复',action:{op:'pause',paused:false}}) : send({op:'pause',paused:true})}>
            <Icon name={data.paused?'play':'pause'}/>{data.paused?'恢复发送':'暂停发送'}
          </button>
          {demo&&page==='desk'&&<button disabled={busy} className="primary" onClick={()=>open({kind:'inject'})}><Icon name="plus"/>模拟消息</button>}
          {(page==='status'||(page==='desk'&&!demo))&&<button disabled={busy||(!demo&&!data.graph.connected)} className="primary" onClick={()=>send({op:'sync'})}>立即同步</button>}
        </div>
      </header>
      {error&&<p className="alert banner" role="alert">连接异常，当前显示 {refreshed} 的快照。{error}</p>}
      {data.paused&&<p className="alert banner">已暂停发送。消息监控仍在运行，未提交的待发项需要重新审核。</p>}
      <div className="stage" aria-busy={busy}>
        {page==='desk'&&<Inbox key={location.event??'desk'} entryId={location.event} {...view}/>}
        {page==='chats'&&<Chats {...view}/>}
        {page==='memory'&&<Memory {...view}/>}
        {page==='jobs'&&<Jobs {...view}/>}
        {page==='status'&&<Status {...view}/>}
      </div>
      <footer className="between footer"><span>{demo?'演示数据 · 不会发送至 Teams':'仅本人可见 · 实时数据'}</span><span>上次刷新 {refreshed}</span></footer>
    </main>
    {overlay&&<Editor modal={overlay} data={data} send={send} busy={busy} error={feedback} close={()=>setOverlay(undefined)}/>}
    {notice&&<div className="toast" role="status">{notice}</div>}
  </div>;
}
prepareAuth();
createRoot(document.getElementById('root')!).render(<App/>);
