import type { ReactNode } from 'react';
import type { Chat, Entry, Fact, State, Action, Ticket } from './types';

export type Overlay =
  | { kind:'confirm'; title:string; text:ReactNode; commit:string; action:Action; danger?:boolean }
  | { kind:'chat'; chat?:Chat }
  | { kind:'fact'; fact?:Fact; source?:Entry }
  | { kind:'edit'; event:Entry }
  | { kind:'propose'; ticket:Ticket }
  | { kind:'inject' }
  | { kind:'auth'; send:boolean };
export interface View {
  data:State;
  open:(modal:Overlay)=>void;
  navigate:(page:Page, event?:number)=>void;
  busy:boolean;
}
export type Page = 'desk'|'chats'|'memory'|'jobs'|'status';
