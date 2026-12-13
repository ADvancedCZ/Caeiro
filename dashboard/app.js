'use strict';

const { chats, events, inputs } = window.REPLAY;
const get = id => document.getElementById(id);
const findChat = id => chats.find(c => c.id === id);
const labels = { draft: '待审阅', review: '需本人处理', ignore: '已忽略', observe: '仅观察',
  takeover: '已接管', done: '已审阅' };
const modes = { off: '关闭', observe: '仅观察', draft: '生成草稿' };
const initial = Object.fromEntries(chats.map(c => [c.id, c.mode]));
const escapeText = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const icon = path => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
const tag = (name, text) => `<span class="tag ${name}">${text}</span>`;
const avatar = e => `<div class="face ${e.chat}">${escapeText(e.author[0])}</div>`;
const state = { page:'desk', paused:false, picked:events[0]?.id, pending:false,
  modes:{...initial}, actions:{}, edits:{} };
let timer;
function notify(message) {
  get('notice').textContent = message;
  clearTimeout(timer);
  timer = setTimeout(() => get('notice').textContent = '', 2900);
}

function route(e) {
  if (state.modes[e.chat] === 'observe') return 'observe';
  return state.actions[e.id] ?? e.route;
}

function visible() {
  if (state.paused) return [];
  return events.filter(e => state.modes[e.chat] !== 'off');
}
const pending = e => ['draft', 'review'].includes(route(e));

function item(e, selected) {
  const status = route(e);
  return `<button class="item" data-pick="${e.id}" aria-pressed="${selected}">
    <div class="itemtop"><div class="identity">${avatar(e)}<strong>${escapeText(findChat(e.chat).name)}</strong></div>
    ${tag(status, labels[status])}</div>
    <div class="itemtop"><p>${escapeText(e.author)}　${escapeText(e.body)}</p><span class="time">${e.time}</span></div>
  </button>`;
}

function detail(e) {
  if (!e) return '<div class="empty">没有选中的消息</div>';
  const chat = findChat(e.chat);
  const status = route(e);
  const draft = (status === 'draft' || status === 'done') && e.draft;
  const text = state.edits[e.id] ?? e.draft;
  const reason = {
    draft: e.ticket ? '模拟任务已完成。当前聊天可以使用验收记录，回复仍需本人审阅。' :
      '当前聊天已获准使用评审安排。地点和时间来自同一条有效记录。',
    review: '没有可用于此聊天的有效交付日期。请本人核实后回复，助手不会作出承诺。',
    observe: '当前为观察模式，只记录消息，不生成草稿或创建任务。',
    ignore: '这是一条确认收到的消息，无需回复。',
    done: '审阅结果已保留在本页。未连接发件服务。',
    takeover: '这条消息由本人处理，助手不再跟进。'
  }[status];
  const edit = `<button class="link" id="edit">${icon('M15 5l4 4M4 20l4-1L21 6l-4-4L4 15z')}编辑</button>`;
  return `<div class="paneltop"><div><h2>${escapeText(chat.name)}</h2>
     <p class="sub">${chat.audience}　·　密级上限 L${chat.level}　·　${e.ticket && status !== 'observe' ? '任务回报 #'+e.ticket : 'Teams 聊天'}</p></div>
     ${tag(status,labels[status])}</div>
     <div class="detail">
       <div class="meta">${avatar(e)}<b>${escapeText(e.author)}</b><span class="time">${e.time}</span></div>
       <p class="question">${escapeText(e.body)}</p>
       ${draft ? `<div class="composer"><div class="hrow"><h3>${icon('M4 5h16v11H9l-5 4z M8 9h8 M8 12h4')}Caeiro 草稿</h3>
         ${status === 'draft' ? edit : ''}</div><p id="copy">${escapeText(text)}</p></div>` : ''}
       <div class="reason"><strong>${draft ? (state.edits[e.id] ? '已在本页修改' : '草稿依据') : '处理说明'}</strong>
       ${draft && state.edits[e.id] ? '本次手动编辑仅用于预览，未重新验证内容。' : reason}</div>
       ${pending(e) ? `<div class="btns"><button class="outline" data-action="takeover">我来接管</button>
       ${draft ? `<button class="solid" data-action="done">${icon('M4 12l5 5L20 6')}标记已审阅</button>` : ''}</div>` :
       (state.actions[e.id] ? '<div class="btns"><button class="outline" data-action="undo">撤销本次处理</button></div>' : '')}
     </div>`;
}

function desk() {
  const all = visible();
  const todo = all.filter(pending);
  const list = state.pending ? todo : all;
  const selected = list.find(e => e.id === state.picked) ?? list[0];
  state.picked = selected?.id;
  return `<div class="desk">
    <div class="panel"><div class="listtop"><h2>消息队列</h2>
      <div class="pills">
        <button data-filter="all" aria-pressed="${!state.pending}">全部 ${all.length}</button>
        <button data-filter="pending" aria-pressed="${state.pending}">待处理 ${todo.length}</button>
      </div></div>
      <div class="queue">${list.map(e => item(e,e === selected)).join('') ||
        `<div class="empty">${state.paused ? '监控已暂停' : '当前没有消息'}</div>`}</div>
    </div>
    <article class="panel" aria-label="处理详情">${detail(selected)}</article>
  </div>`;
}

function settings() {
  return `<div class="panel rows">${chats.map(c => `<div class="hrow">
    <div><h3>${escapeText(c.name)}</h3><p class="muted">${c.audience}　·　密级上限 L${c.level}</p></div>
    <select data-mode="${c.id}" aria-label="${escapeText(c.name)} 监控模式">${
      Object.entries(modes).map(([key,label]) => `<option value="${key}" ${state.modes[c.id] === key ? 'selected' : ''}>${label}</option>`).join('')
    }</select></div>`).join('')}</div>`;
}

function components() {
  const stats = [
    ['Collector · 消息采集', `${inputs} 次合成输入，去重后保留 ${events.length} 条`, '已回放'],
    ['Classifier · 分段与分类', '按固定样例句判断意图，未启用模型和多消息分段', '规则样例'],
    ['Router · 任务分发', `${events.filter(e=>e.ticket).length} 条请求进入模拟任务队列`, '已回放'],
    ['Worker · 工作执行', '模拟核对验收记录，未调用外部工具', '已回放'],
    ['Memory · 聊天记忆', '按目标聊天、密级、授权和版本筛选依据', '已回放'],
    ['Caeiro · 回复', `生成 ${events.filter(e=>e.draft).length} 份草稿，未启用真实发件箱`, '仅草稿'],
    ['Microsoft Teams', '未授权，未订阅真实聊天', '未连接'],
    ['Clade', '尚未绑定项目运行', '未连接']
  ];
  return `<div class="panel rows">${stats.map(([title,desc,status]) => `<div class="hrow">
    <div><h3>${title}</h3><p class="muted">${desc}</p></div>${tag(status === '已回放' ? 'ok' : '',status)}</div>`).join('')}</div>`;
}

function render() {
  const count = Object.values(state.modes).filter(v => v !== 'off').length;
  const [title, subtitle, content] = {
    desk:['消息工作台',state.paused ? '监控已暂停，恢复后可继续查看回放。' :
      `监控 ${count} 个聊天　·　${visible().filter(pending).length} 条消息待处理`,desk],
    chats:['聊天设置','切换模式以预览消息队列的变化。上调模式不会为历史消息补生成草稿。',settings],
    status:['组件状态','显示最近一次 Rust 离线回放的结果，不代表实时服务状态。',components]
  }[state.page];
  get('heading').textContent = title;
  get('subtitle').textContent = subtitle;
  get('pause').innerHTML = state.paused ? icon('M6 4v16l13-8z')+'恢复监控' :
    icon('M7 5v14M17 5v14')+'暂停监控';
  document.querySelectorAll('nav button').forEach(b => {
    if (b.dataset.view === state.page) b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  });
  get('view').innerHTML = content();
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const {view,filter,pick,action} = button.dataset;
  if (view) state.page = view;
  else if (button.id === 'pause') state.paused = !state.paused;
  else if (button.id === 'reset') { location.reload(); return; }
  else if (filter) state.pending = filter === 'pending';
  else if (pick) state.picked = Number(pick);
  else if (action) {
    if (action === 'undo') delete state.actions[state.picked];
    else state.actions[state.picked] = action;
    notify('已更新本地处理状态，未发送消息');
  } else if (button.id === 'edit') {
    const copy = get('copy');
    const field = document.createElement('textarea');
    field.value = copy.textContent;
    field.setAttribute('aria-label','编辑演示草稿');
    field.addEventListener('input', () => { state.edits[state.picked] = field.value; });
    copy.replaceWith(field);
    field.focus();
    button.textContent = '完成编辑';
    button.id = 'finish';
    return;
  }
  const scroll = document.querySelector('.queue')?.scrollTop;
  render();
  if (scroll && pick) document.querySelector('.queue').scrollTop = scroll;
});

document.addEventListener('change', event => {
  const chat = event.target.dataset.mode;
  if (!chat) return;
  state.modes[chat] = event.target.value;
  for (const e of events.filter(e=>e.chat === chat)) {
    delete state.edits[e.id];
    delete state.actions[e.id];
  }
  notify('本地回放设置已更新');
});
render();
