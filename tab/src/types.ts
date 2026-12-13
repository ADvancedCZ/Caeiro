export type Mode = 'off' | 'observe' | 'draft' | 'auto';
export type Route = 'ignore' | 'observe' | 'review' | 'draft' | 'queued' | 'sending' | 'sent' | 'rejected' | 'takeover' | 'unknown' | 'stale' | 'failed' | 'work' | 'deleted';
export type Kind = 'fact' | 'style' | 'persona' | 'knowledge';
export interface Chat {
  id: string;
  name: string;
  project: string;
  internal: boolean;
  mode: Mode;
  level: number;
  learn: boolean;
  work: boolean;
  quietStart: number;
  quietEnd: number;
  version: number;
  healthy: boolean;
  autoReady?: boolean;
  samples?: number;
}
export interface Entry {
  id: number;
  chat: string;
  author: string;
  body: string;
  time: number;
  route: Route;
  intent: string;
  reason: string;
  draft: string | null;
  version: number;
  evidence: string[];
  ticket: number | null;
}
export interface Fact {
  id: number;
  rev: number;
  project: string;
  topic: string;
  value: string;
  level: number;
  chats: string[];
  status: 'active' | 'candidate' | 'retired';
  kind: Kind;
  source: number | null;
  validFrom?: number;
  validUntil?: number | null;
}
export interface Ticket {
  id: number;
  chat: string;
  event: number;
  state: string;
  kind: string;
  reason: string;
  digest?: string;
}
export interface State {
  mode: 'demo' | 'live';
  paused: boolean;
  graph: { connected:boolean; canSend:boolean; tenant:string; owner:string };
  components: { name:string; state:string; detail:string }[];
  chats: Chat[];
  events: Entry[];
  facts: Fact[];
  tickets: Ticket[];
  audit: { at:number; action:string; detail:string }[];
}
export interface GraphChat { id:string; name:string; kind:string }
export type Action =
  | { op:'pause'; paused:boolean }
  | { op:'chat' } & Omit<Chat,'healthy'|'autoReady'|'samples'>
  | { op:'approve'|'reject'|'takeover'; id:number; version:number }
  | { op:'edit'; id:number; version:number; body:string }
  | { op:'resolve'; id:number; version:number; delivered:boolean }
  | { op:'fact'; id?:number; rev?:number; source?:number; kind:Kind; project:string; topic:string; value:string; level:number; chats:string[]; validFrom?:number; validUntil?:number }
  | { op:'forget'; id:number; rev:number }
  | { op:'retry'|'cancel'; id:number }
  | { op:'propose'; id:number; text:string }
  | { op:'inject'; chat:string; body:string; author:string }
  | { op:'sync'|'logout' };
export type Submit = (action:Action) => Promise<boolean>;
