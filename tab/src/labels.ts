import type { Kind, Mode, Route, State, Entry } from './types.ts';

export const routes: Record<Route,string> = {
  ignore:'已忽略', observe:'仅观察', review:'需本人处理', draft:'待审阅', queued:'已排队',
  sending:'发送中', sent:'已发送', rejected:'已拒绝', takeover:'已接管', unknown:'待对账',
  stale:'已失效', failed:'失败', work:'执行任务', deleted:'已删除'
};
export const modes: Record<Mode,string> = { off:'关闭监控', observe:'仅观察', draft:'生成草稿', auto:'有限自动回复' };
export const kinds: Record<Kind,string> = { fact:'项目事实', style:'回复风格', persona:'助手人格', knowledge:'通用知识' };
export const intents:Record<string,string> = {
  ignore:'无需回复', answer:'普通问答', work:'任务请求', clade:'项目查询', cancel:'取消任务', update:'更新任务', review:'本人确认'
};
export const jobs:Record<string,string> = {
  queued:'已排队', running:'执行中', done:'已完成', succeeded:'已完成', failed:'失败', blocked:'受阻', cancelled:'已取消', stale:'已失效'
};
export const health:Record<string,string> = {
  ok:'正常', healthy:'正常', active:'运行中', running:'运行中', ready:'就绪', demo:'模拟', local:'本地',
  offline:'离线', paused:'已暂停', unknown:'未知', warning:'注意', warn:'注意', failed:'失败', error:'异常',
  disconnected:'未连接', blocked:'受阻', degraded:'受限', disabled:'已停用', off:'关闭', idle:'空闲', connected:'已连接'
};

export function showTime(at:number) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '时间未知';
  return d.toLocaleString('zh-CN', {
    month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false
  });
}
export const pending = (e:Entry) => ['draft','review','unknown','failed'].includes(e.route);
export const active = (e:Entry) => ['draft','review','work','queued','failed'].includes(e.route);
export const chatName = (data:State, id:string) => data.chats.find(c=>c.id===id)?.name || '未命名聊天';
export const canApprove = (data:State,e:Entry) => e.route==='draft' && !!e.draft && !data.paused
  && (data.mode==='demo'||data.graph.canSend) && data.chats.some(c=>c.id===e.chat&&c.healthy&&['draft','auto'].includes(c.mode));
export function tone(status:string) {
  if (['review','unknown','candidate','blocked','warning','warn','degraded','paused'].includes(status)) return 'amber';
  if (['failed','error','rejected'].includes(status)) return 'red';
  if (['sent','done','active','succeeded','healthy','ready','ok','connected','auto'].includes(status)) return 'green';
  if (['draft','work','sending','running','queued'].includes(status)) return 'blue';
  return 'gray';
}
