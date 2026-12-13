import { useState } from 'react';
import type { View } from './context';
import type { Entry } from './types';
import { routes, pending, showTime, chatName, intents, canApprove, active } from './labels';
import { Icon, Empty, Badge, Logo } from './ui';

function Preview({ data, open, navigate, busy, e }: View & {e:Entry}) {
  const chat = data.chats.find(c=>c.id===e.chat);
  const demo = data.mode==='demo';
  const title = chatName(data,e.chat);
  const current = {id:e.id,version:e.version};
  const approveLabel = demo ? '批准模拟发送' : '批准并发送';
  const blocked = data.paused ? '发送已暂停' : !demo && !data.graph.canSend ? '未授权发件' : '请核对聊天设置和同步状态';
  const stale = ['deleted','stale'].includes(e.route);
  const showDraft = e.draft && !stale;
  const canEdit = e.route==='draft' || e.route==='review';
  const hasEvidence = e.evidence.length>0 && !stale;

  return <article className="card preview">
    <header className="between">
      <div>
        <h2>{title}</h2>
        <div className="sub row"><Icon name="lock"/>{chat?.internal?'组织内部':'受限受众'} · L{chat?.level ?? '–'} · {chat?.project}</div>
      </div>
      <Badge status={e.route}>{demo && e.route==='sent'?'已模拟发送':routes[e.route] || e.route}</Badge>
    </header>
    <section>
      <div className="row">
        <span className="avatar">{e.author?.slice(0,1) || '?'}</span>
        <strong>{e.author}</strong><time>{showTime(e.time)}</time>
      </div>
      <p className="question">{e.route==='deleted' ? '原消息已删除' : e.body}</p>
      <div className="row wrap meta">
        <span>{intents[e.intent]||e.intent}</span>
        {e.ticket!=null && <button className="link" onClick={()=>navigate('jobs')}>工单 #{e.ticket}<Icon name="arrow"/></button>}
        {chat?.learn && !stale && e.route!=='ignore' && e.body && <button className="link" onClick={()=>open({kind:'fact',source:e})}>提取记忆</button>}
      </div>
      {showDraft && <section className="draftBox">
        <div className="between">
          <h3><Icon name="chat"/>{e.route==='sent' ? '回复记录' : 'Caeiro 草稿'} <small>v{e.version}</small></h3>
          {e.route==='draft' && <button className="link" onClick={()=>open({kind:'edit',event:e})}><Icon name="edit"/>编辑</button>}
        </div>
        <p>{e.draft}</p>
      </section>}
      {e.reason && <p className="explanation">{e.reason}</p>}
      {hasEvidence && <div className="evidence">
        <h3><Icon name="memory"/>回复依据</h3>
        {e.evidence.map((source,i)=><p key={i}>{source}</p>)}
      </div>}
      {e.route==='draft' && !canApprove(data,e) && <p className="alert">{blocked}</p>}
      {e.route==='unknown' && <p className="alert">未收到明确回执。请核对聊天中的实际消息，对账操作不会重新发送。</p>}
    </section>
    <footer>
      <div className="sub">{demo ? '模拟环境，仅记录到本机' : '发件身份为已授权的本人账号'}</div>
      <div className="row wrap actions">
        {canEdit && <button className="plain danger" disabled={busy} onClick={()=>open({kind:'confirm',title:'拒绝本次回复',text:'将取消此消息的待审回复。',commit:'确认拒绝',action:{op:'reject',...current}})}>拒绝</button>}
        {active(e) && <button disabled={busy} onClick={()=>open({kind:'confirm',title:'由本人接管',text:'停止助手对这条消息的后续处理。已发送的内容无法撤回。',commit:'确认接管',action:{op:'takeover',...current}})}>我来接管</button>}
        {e.route==='draft' && <button className="primary" disabled={busy||!canApprove(data,e)}
          onClick={()=>open({kind:'confirm',title:approveLabel,text:<>
            <p>{demo?'模拟回复至':'以本人身份发送至'} <strong>{title}</strong> · v{e.version}</p>
            <p className="quote">{e.draft}</p>
            <p>{demo?'只写入本地记录，不联系任何人。':'提交后将进入发件队列。请确认所有聊天成员均可接收此内容。'}</p>
          </>,commit:demo?'确认模拟发送':'确认发送到 Teams',action:{op:'approve',...current}})}><Icon name="send"/>{approveLabel}</button>}
        {e.route==='unknown' && [true,false].map(delivered=><button key={String(delivered)}
          onClick={()=>open({kind:'confirm',title:'确认人工对账',text:'仅在已核对原聊天后操作。此操作记录结果，不会重发。',commit:delivered?'确认已送达':'确认未送达',action:{op:'resolve',...current,delivered}})}>
          {delivered?'已送达':'未送达'}
        </button>)}
      </div>
    </footer>
  </article>;
}

export function Inbox({entryId,...view}:View & {entryId?:number}) {
  const {data}=view;
  const demo = data.mode==='demo';
  const [filter,setFilter] = useState<'all'|'todo'|'work'>('all');
  const [chosen,setChosen] = useState(entryId);
  const all = data.events;
  const todo = all.filter(pending);
  const events = filter==='todo' ? todo : filter==='work' ? all.filter(e=>e.ticket!=null) : all;
  const selected = events.find(e=>e.id===chosen) ?? (demo ? events.find(pending)??events[0] : undefined);
  return <div className="desk">
    <aside className="card queue">
      <div className="tabs">
        <button aria-pressed={filter==='all'} onClick={()=>setFilter('all')}>全部 <span>{all.length}</span></button>
        <button aria-pressed={filter==='todo'} onClick={()=>setFilter('todo')}>待处理 <span>{todo.length}</span></button>
        <button aria-pressed={filter==='work'} onClick={()=>setFilter('work')}>工单</button>
      </div>
      <div className="queue-list">
        {!events.length&&<Empty>当前分组没有消息</Empty>}
        {events.map(e=> <button key={e.id} className="entry" onClick={()=>setChosen(e.id)} aria-pressed={e.id===selected?.id}>
          <div className="between">
            <strong>{demo?chatName(data,e.chat):'聊天 '+(data.chats.findIndex(c=>c.id===e.chat)+1)}</strong>
            <time>{showTime(e.time)}</time>
          </div>
          <div className="snippet">{demo && e.route!=='deleted' ? e.author+'　'+e.body : (intents[e.intent]||e.intent)+' · 消息 #'+e.id}</div>
          <div className="between">
            <Badge status={e.route}>{demo && e.route==='sent'?'已模拟发送':routes[e.route] || e.route}</Badge>
            {e.ticket!=null && <small>工单 #{e.ticket}</small>}
          </div>
        </button>)}
      </div>
    </aside>
    {selected ? <Preview {...view} e={selected}/> : <article className="card blank">
      <Logo/><h2>{events.length ? '选择一条消息查看详情' : '暂时没有消息'}</h2>
      <p>{events.length ? '原文和草稿仅在选中后显示。' : demo ? '可使用模拟消息体验审批流程。' : '请检查聊天设置和授权状态。'}</p>
      {demo && !events.length && <button onClick={()=>view.open({kind:'inject'})}>模拟消息</button>}
    </article>}
  </div>;
}
