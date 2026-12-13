import { app, authentication } from '@microsoft/teams-js';
import type { State, Action, GraphChat } from './types';

const sessionKey = 'caeiro.local';
const embedded = window.self !== window.top || new URLSearchParams(location.search).get('teams') === '1';
const loopback = location.hostname==='127.0.0.1' || location.hostname==='localhost';
let initial: Promise<void> | undefined;

export function prepareAuth() {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (token) {
    history.replaceState(null, '', location.pathname + location.search);
    if (!embedded && loopback) sessionStorage.setItem(sessionKey, token);
  }
}

async function credential() {
  if (embedded) {
    // Never let the iframe fall back to a local browser token.
    initial ??= app.initialize().then(()=>{ void app.notifySuccess().catch(()=>{}); }).catch(err=>{
      initial=undefined;
      throw err;
    });
    await initial;
    return authentication.getAuthToken();
  }
  const secret = loopback && sessionStorage.getItem(sessionKey);
  if (!secret) throw new Error('请使用服务启动时显示的完整工作台链接，或在 Teams 个人应用中打开。');
  return secret;
}

export class RequestError extends Error {
  readonly status: number;
  constructor(message:string, status:number) { super(message); this.status=status; }
}

async function request<T>(path:string, payload?:unknown):Promise<T> {
  const token = await credential();
  const response = await fetch(path, {
    method:payload ? 'POST' : 'GET',
    headers: { 'Authorization':'Bearer '+token, ...(payload ? {'Content-Type':'application/json'} : {}) },
    cache:'no-store',
    credentials:'omit',
    redirect:'error',
    signal:AbortSignal.timeout(45_000),
    body:payload ? JSON.stringify(payload) : undefined
  });
  const result = await response.json().catch(()=>null);
  if (!response.ok || !result) {
    throw new RequestError(typeof result?.error === 'string' ? result.error : '服务请求失败，状态码 '+response.status, response.status);
  }
  return result;
}

export const getState = () => request<State>('/api/state');
export const update = (action:Action) => request<State>('/api/action', action);
export const availableChats = () => request<GraphChat[]>('/api/chats');

export async function login(send:boolean) {
  // Open on user gesture. Keep any subsequently navigated page away from the
  // dashboard and its local session; popup blockers must not change permissions.
  const popup = embedded ? null : window.open('about:blank','_blank');
  if (!embedded && !popup) throw new Error('无法打开 Microsoft 登录窗口，请允许此站点弹出窗口。');
  if (popup) { popup.opener = null; popup.sessionStorage.removeItem(sessionKey); }
  try {
    const result = await request<{url:string}>('/api/login',{send});
    const url = new URL(result.url);
    if (url.origin !== 'https://login.microsoftonline.com' || url.username || url.password)
      throw new Error('Microsoft 登录地址不符合预期。');
    if (popup) popup.location.replace(url.href);
    else await app.openLink(url.href);
  } catch (err) {
    popup?.close();
    throw err;
  }
}
