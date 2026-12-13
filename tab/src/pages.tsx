import { useState } from 'react';
import type { View } from './context';
import { Badge, Empty, Icon, Search } from './ui';
import { chatName, health, jobs, kinds, modes, showTime } from './labels';

export function Chats({data,open,busy}:View) {
  const [query,setQuery]=useState('');
  const rows=data.chats.filter(c=>(c.name+' '+c.project).toLowerCase().includes(query.trim().toLowerCase()));
  const graph=data.graph;
  return <div className="stack">
    <section className="card padded">
      <div className="between wrap">
        <div>
          <h2>Microsoft Teams</h2>
          <p className="sub">{data.mode==='demo' ? '模拟环境，不连接组织账号。'
            : graph.connected ? (graph.canSend?'已授权读取和代发':'已授权读取，未授权代发') : '未连接组织账号'}</p>
        </div>
        {data.mode==='live' && <div className="row wrap">
          <button disabled={busy} onClick={()=>open({kind:'auth',send:false})}>{graph.connected?'重新授权读取':'授权读取'}</button>
          {!graph.canSend && <button disabled={busy||!graph.connected} onClick={()=>open({kind:'auth',send:true})}>授权代发</button>}
          {graph.connected&&<button className="danger" disabled={busy} onClick={()=>open({kind:'confirm',title:'断开账号连接',text:'将停止凭此连接同步和代发。已保存的本地记录需另行清理。',commit:'断开连接',action:{op:'logout'},danger:true})}>断开连接</button>}
        </div>}
      </div>
      {data.mode==='live' && <details>
        <summary>当前部署身份</summary>
        <p className="sub">组织 {graph.tenant}<br/>本人 {graph.owner}</p>
      </details>}
    </section>
    <div className="between wrap">
      <Search hint="查找聊天或项目" value={query} onChange={setQuery}/>
      <button className="primary" disabled={busy||(data.mode==='live'&&!graph.connected)} onClick={()=>open({kind:'chat'})}><Icon name="plus"/>添加聊天</button>
    </div>
    <div className="card rows">
      {!rows.length&&<Empty>没有匹配的聊天</Empty>}
      {rows.map(c=><div key={c.id} className="line">
        <div className="grow">
          <h3>{c.name}</h3>
          <p className="sub">{c.project} · {c.internal?'内部':'受限受众'} · L{c.level} · {c.learn?'可学习':'关闭学习'} · {c.work?'可执行任务':'不执行任务'}</p>
          {c.quietStart!==c.quietEnd&&<p className="sub">静默 {c.quietStart}:00 至 {c.quietEnd}:00</p>}
        </div>
        <Badge status={c.mode}>{modes[c.mode]}</Badge>
        <span className="sub">{c.mode==='off'?'未监控':c.healthy?'同步正常':'等待同步'}</span>
        <button onClick={()=>open({kind:'chat',chat:c})}>设置</button>
      </div>)}
    </div>
  </div>;
}

export function Memory({data,open,navigate}:View) {
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState('');
  const facts=data.facts.filter(f=>(!filter || filter===f.status) &&
     [f.value,f.topic,f.project,kinds[f.kind]].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="stack">
    <div className="between wrap">
      <div className="row wrap">
        <Search hint="查找主题、项目或内容" value={query} onChange={setQuery}/>
        <select aria-label="记忆状态" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部状态</option><option value="active">已确认</option>
          <option value="candidate">待确认</option>
        </select>
      </div>
      <button className="primary" onClick={()=>open({kind:'fact'})}><Icon name="plus"/>新增记忆</button>
    </div>
    <div className="card rows">
      {!facts.length && <Empty>没有符合条件的记忆</Empty>}
      {facts.map(f=> <section className="padded" key={f.id+'-'+f.rev}>
        <div className="between wrap">
          <div className="row wrap"><h3>{f.topic}</h3><small>#{f.id} v{f.rev}</small>
            <Badge status={f.status}>{f.status==='candidate'?'待确认':f.status==='active'?'已确认':'历史版本'}</Badge>
          </div>
          <span className="sub">{f.project} · {kinds[f.kind]} · L{f.level}</span>
        </div>
        <p className="value">{f.value}</p>
        {f.validUntil && <p className="sub">截止 {new Date(f.validUntil).toLocaleString('zh-CN')}</p>}
        <div className="between wrap">
          <div className="grow">
            <p className="sub">{f.status==='candidate'?'候选范围':'授权范围'}　{f.chats.map(id=>chatName(data,id)).join('、') || '无当前授权'}</p>
            {f.source!=null&&<button className="link" onClick={()=>navigate('desk',f.source!)}>来源消息 #{f.source}<Icon name="arrow"/></button>}
          </div>
          {f.status!=='retired' && <div className="row">
            <button className="plain danger" onClick={()=>open({kind:'confirm',title:'删除全部修订',text:<p>删除「{f.topic}」的本地记忆与全部版本，引用它的草稿将失效。此操作无法撤销，不会删除 Teams 消息。</p>,danger:true,commit:'永久删除记忆',action:{op:'forget',id:f.id,rev:f.rev}})}>删除</button>
            <button onClick={()=>open({kind:'fact',fact:f})}>{f.status==='candidate'?'审阅候选':'修订与授权'}</button>
          </div>}
        </div>
      </section>)}
    </div>
  </div>;
}

export function Jobs({data,open,navigate}:View) {
  return <div className="card rows">
    {!data.tickets.length&&<Empty>还没有工单。允许执行任务的聊天可以创建工单。</Empty>}
    {data.tickets.map(t=><section key={t.id} className="padded">
      <div className="between wrap">
        <h3>#{t.id}　{t.kind==='clade'?'Clade 项目查询':t.kind==='model'?'模型建议':'核对记录'} · {chatName(data,t.chat)}</h3>
        <Badge status={t.state}>{jobs[t.state]||t.state}</Badge>
      </div>
      <p className="value">{t.reason}</p>
      {t.digest&&<p className="sub">结果摘要　{t.digest}</p>}
      <div className="between wrap">
        <button className="link" onClick={()=>navigate('desk',t.event)}>查看来源消息 #{t.event}<Icon name="arrow"/></button>
        <div className="row">
          {['queued','running','blocked'].includes(t.state)&&<button onClick={()=>open({kind:'confirm',title:'停止工单 #'+t.id,text:'禁止继续提交此工单的结果，已经生效的外部操作需独立核查。',commit:'停止工单',danger:true,action:{op:'cancel',id:t.id}})}>停止</button>}
          {t.state==='blocked'&&<button onClick={()=>open({kind:'confirm',title:'重试工单 #'+t.id,text:'请检查授权和项目绑定是否仍然有效。',commit:'重新排队',action:{op:'retry',id:t.id}})}>重试</button>}
          {t.kind==='clade'&&['done','succeeded'].includes(t.state)&&<button onClick={()=>open({kind:'propose',ticket:t})}>提议项目记忆</button>}
        </div>
      </div>
    </section>)}
  </div>;
}

export function Status({data}:View) {
  return <div className="stack">
    <section className="card rows">
      {data.components.map(c=><div className="line" key={c.name}>
        <div className="grow"><h3>{c.name}</h3><p className="sub">{c.detail}</p></div>
        <Badge status={c.state}>{health[c.state]||c.state}</Badge>
      </div>)}
    </section>
    <h2>近期操作</h2>
    <section className="card rows">
      {!data.audit.length && <Empty>暂无记录</Empty>}
      {data.audit.map((a,i)=><div key={i} className="line audit">
        <time>{showTime(a.at)}</time><strong>{a.action}</strong><span className="sub grow">{a.detail}</span>
      </div>)}
    </section>
  </div>;
}
