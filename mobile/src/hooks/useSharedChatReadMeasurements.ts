import { useEffect, useLayoutEffect, useRef } from 'react';
import { AppState, Keyboard, useWindowDimensions, type View } from 'react-native';
import { mobileSharedViewedPairs, type createMobileViewedRecipient } from '../utils/chatViewedRecipient';
import type { ViewedMessage } from '../utils/chatViews';

type Recorder = ReturnType<typeof createMobileViewedRecipient>;
type Bounds = {x:number;y:number;width:number;height:number};
type Row = {id:string; view_version?:string;sender_id:string;attachment_id?:unknown;message?:unknown};
type Mounted = {row:Row;view:View};
type Options = {
  actor: string; current: () => boolean; recorder: () => Recorder | null;
  enabled: () => boolean; rendered: () => ReadonlyMap<string,Row>;
  hints: () => readonly string[];
};

const samplePeriod = 125;
export const sharedChatReadMeasurementBudget = 80;
const grantPoll = 5000;
const maxBatch = 32;
export const sharedChatMonotonicNow = () => typeof globalThis.performance?.now === 'function' ? performance.now() : NaN;

export function useSharedChatReadMeasurements(options: Options) {
  const latest = useRef(options); latest.current = options;
  const window = useWindowDimensions();
  const viewport = useRef<View>(null);
  const views = useRef(new Map<string,Mounted>());
  const callbacks = useRef(new WeakMap<Row,(view:View|null)=>void>());
  const phase = useRef({ revision:0, focus:true, laidOut:false, input:false, keyboard:false, lastPoll:-Infinity });
  const covers = useRef(new Set<string>());
  const breakContinuity = (grant = false) => {
    phase.current.revision++;
    if (grant) {
      phase.current.lastPoll = -Infinity;
      latest.current.recorder()?.interrupt();
    } else latest.current.recorder()?.breakContinuity();
  };
  const eligible = () => {
    const p=phase.current;
    return latest.current.current() && latest.current.enabled() && AppState.currentState === 'active'
      && p.focus && p.laidOut && !p.input && !p.keyboard && !Keyboard.isVisible?.()
      && covers.current.size === 0;
  };
  const cover = (key:string,value:boolean) => {
    if (covers.current.has(key)===value) return;
    if (value) covers.current.add(key); else covers.current.delete(key);
    breakContinuity(true);
  };
  const input = (focused:boolean) => {
    if (phase.current.input===focused) return;
    phase.current.input=focused;
    breakContinuity(true);
  };
  useLayoutEffect(() => { breakContinuity(true); },[window.width,window.height,window.scale]);
  const currentWindow=useRef(window);
  currentWindow.current=window;

  useEffect(() => {
    let alive = true, pending = false;
    const suspend = () => breakContinuity(true);
    const keyboard = (shown:boolean) => { phase.current.keyboard=shown; suspend(); };
    const subscriptions = [
      AppState.addEventListener('change', suspend),
      AppState.addEventListener('blur', () => { phase.current.focus=false; suspend(); }),
      AppState.addEventListener('focus', () => { phase.current.focus=true; suspend(); }),
      Keyboard.addListener('keyboardWillShow', () => keyboard(true)),
      Keyboard.addListener('keyboardDidShow', () => keyboard(true)),
      Keyboard.addListener('keyboardDidHide', () => keyboard(false)),
    ];
    const timer=setInterval(() => {
      const o=latest.current, recorder=o.recorder(), list=viewport.current;
      if (!recorder || !o.enabled() || !eligible() || !list || pending) return;
      const ids=new Set<string>();
      // Hints only. Re-measure stationary rows after resume even when FlatList
      // does not emit a fresh viewability event. Never infer visibility here.
      for (const id of o.hints()) { ids.add(id); if(ids.size===maxBatch) break; }
      for (const id of views.current.keys()) { if(ids.size===maxBatch) break; ids.add(id); }
      const chosen: {entry:Mounted;pair:ViewedMessage}[]=[];
      for (const id of ids) {
        const entry=views.current.get(id), row=entry?.row;
        if (!entry || row!==o.rendered().get(id) || !row || row.sender_id===o.actor
          || row.attachment_id!==null || !row.message || typeof row.view_version!=='string') continue;
        chosen.push({entry,pair:{id,viewVersion:row.view_version}});
      }
      if (!chosen.length) { recorder.breakContinuity(); return; }
      const now=sharedChatMonotonicNow();
      if (!Number.isFinite(now)) { recorder.interrupt(); return; }
      if (now-phase.current.lastPoll>=grantPoll) {
        phase.current.lastPoll=now;
        recorder.refreshGrant();
      }
      if (!recorder.hasGrant()) return;
      const revision=phase.current.revision, dimensions=currentWindow.current;
      const unchanged=()=>alive && eligible() && latest.current.enabled()
        && recorder===latest.current.recorder() && list===viewport.current && phase.current.revision===revision
        && currentWindow.current.width===dimensions.width && currentWindow.current.height===dimensions.height;
      const exact=(entry:Mounted)=>views.current.get(entry.row.id)===entry
        && latest.current.rendered().get(entry.row.id)===entry.row;
      pending=true;
      // One bounded attempt. Missing callbacks never extend dwell, and late
      // callbacks cannot be used for a newer sample or after a cover/scroll.
      const measured: (Bounds|undefined)[]=new Array(chosen.length+1);
      let remaining=measured.length, finished=false;
      const finish=(timedOut:boolean)=>{
        if(finished)return;
        finished=true;clearTimeout(timeout);pending=false;
        if(!unchanged())return;
        if(timedOut || !measured[0] || !chosen.every(({entry})=>exact(entry))) {
          recorder.breakContinuity();return;
        }
        recorder.sample(mobileSharedViewedPairs(chosen.map(({pair},i)=>({pair,rect:measured[i+1]!})),
          measured[0],{x:0,y:0,width:dimensions.width,height:dimensions.height}));
      };
      const timeout=setTimeout(()=>finish(true),sharedChatReadMeasurementBudget);
      [list,...chosen.map(({entry})=>entry.view)].forEach((view,i)=>{
        if (finished) return;
        try {
          view.measureInWindow((x,y,width,height)=>{
            if(finished || measured[i]) return;
            measured[i]={x,y,width,height};
            if(--remaining===0)finish(false);
          });
        } catch { finish(true); }
      });
    },samplePeriod);
    return ()=>{
      alive=false; clearInterval(timer); subscriptions.forEach(s=>s.remove()); suspend();
    };
  },[]);

  return {
    viewport, eligible, cover, input, breakContinuity,
    exactPair(pair:ViewedMessage) {
      const entry=views.current.get(pair.id);
      return !!entry && entry.row===latest.current.rendered().get(pair.id) && entry.row.view_version===pair.viewVersion;
    },
    layout:()=>{phase.current.laidOut=!!viewport.current;breakContinuity();},
    rowRef(row:Row) {
      let callback=callbacks.current.get(row);
      if (!callback) {
        callback=view=>{
          const prior=views.current.get(row.id);
          if (view && (prior?.row!==row || prior.view!==view)) {
            views.current.set(row.id,{row,view});breakContinuity();
          } else if (!view && prior?.row===row) {views.current.delete(row.id);breakContinuity();}
        };
        callbacks.current.set(row,callback);
      }
      return callback;
    },
  };
}
