import { useEffect, useId, useRef, type ReactNode } from 'react';
import { tone } from './labels';

const paths = {
  inbox:'M3 13l3-8h12l3 8v6H3z M3 13h5l2 3h4l2-3h5',
  chat:'M4 4h16v12H9l-5 4z M8 8h8M8 12h5',
  memory:'M4 7l8-4 8 4-8 4-8-4 M4 12l8 4 8-4M4 17l8 4 8-4',
  jobs:'M8 6V4h8v2 M3 7h18v13H3z M3 12l9 2 9-2 M12 12v4',
  pulse:'M2 12h5l3-8 4 16 3-8h5',
  pause:'M8 5v14M16 5v14',
  play:'M6 4v16l13-8z',
  refresh:'M3 10a9 9 0 1 1 2 8M3 4v6h6',
  edit:'M15 5l4 4M4 20l4-1L21 6l-4-4z',
  plus:'M12 5v14M5 12h14',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  close:'M5 5l14 14M5 19L19 5',
  send:'M3 3l18 9-18 9 3-9z M6 12h15',
  arrow:'M5 12h14M13 6l6 6-6 6',
  lock:'M6 10h12v10H6z M8 10V7a4 4 0 1 1 8 0v3M12 14v2',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2'
};
export type Glyph = keyof typeof paths;
export function Icon({name}:{name:Glyph}) {
  return <svg className="icon" aria-hidden="true" viewBox="0 0 24 24"><path d={paths[name]}/></svg>;
}

export function Logo() {
  return <span className="logo"><svg viewBox="0 0 40 40" aria-hidden="true">
    <path d="M33 10A16 16 0 1 0 33 30L27 24A8 8 0 1 1 27 16Z" fill="currentColor"/>
    <circle cx="33" cy="20" r="4" fill="#e48858"/>
  </svg>Caeiro</span>;
}

export function Badge({status,children}:{status:string; children:ReactNode}) {
  return <span className={'badge '+tone(status)}>{children}</span>;
}

export function Empty({children}:{children:ReactNode}) {
  return <div className="empty"><Icon name="inbox"/>{children}</div>;
}

export function Dialog({title,close,children}:{title:string; close:()=>void; children:ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(()=>{
    const dialog = ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return <dialog ref={ref} aria-labelledby={id} onCancel={e=>{e.preventDefault();close();}}>
    <div className="between dialog-title">
      <h2 id={id}>{title}</h2><button className="plain" type="button" aria-label="关闭" onClick={close}><Icon name="close"/></button>
    </div>
    {children}
  </dialog>;
}

export function Search({value,onChange,hint}:{value:string; onChange:(s:string)=>void; hint:string}) {
  return <div className="search"><Icon name="search"/><input type="search" aria-label={hint}
    placeholder={hint} value={value} onChange={e=>onChange(e.target.value)}/></div>;
}
