import { useEffect, useState } from 'react';
import { captureAuthSession } from '../services/authSession';
import { chatOwnerKey, readChatOwner, type ChatOwner } from '../services/chatSession';
import { openWebDisplayProfile, ownDisplayNameChanged } from '../services/displayProfile';
import { shellIdentity } from '../services/shellIdentity';

type Snapshot={current:()=>boolean;name:string|null};

function readCurrentUser(owner:ChatOwner|null): unknown {
  if(!owner)return null;
  try {
    const user=JSON.parse(localStorage.getItem('user')||'null');
    return user?.id===owner.id && (user.companyId??user.company_id)===owner.companyId
      && user.role===owner.role ? user:null;
  } catch { return null; }
}

export function useOwnShellIdentity(pathname:string) {
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [,redraw]=useState(0);
  useEffect(()=>{
    let alive=true,generation=0;
    const refresh=()=>{
      const revision=++generation,owner=readChatOwner();
      setSnapshot(null);redraw(n=>n+1);
      if(!owner || document.visibilityState!=='visible')return;
      const auth=captureAuthSession(), key=chatOwnerKey(owner);
      const current=()=>alive && generation===revision && auth.isCurrent()
        && document.visibilityState==='visible' && chatOwnerKey(readChatOwner())===key;
      const session=openWebDisplayProfile(owner,current);
      void session.read().then(result=>{
        if(current() && result.kind==='profile')setSnapshot({current,name:result.profile.displayName});
      }).catch(()=>{}); // There is no public setting or write on this path.
    };
    const changedUser=()=>redraw(n=>n+1); // canonical photo may change on auth refresh
    window.addEventListener('focus',refresh);
    window.addEventListener('auth-session-changed',refresh);
    window.addEventListener(ownDisplayNameChanged,refresh);
    window.addEventListener('auth-user-updated',changedUser);
    document.addEventListener('visibilitychange',refresh);
    refresh();
    return ()=>{
      alive=false;generation++;
      window.removeEventListener('focus',refresh);
      window.removeEventListener('auth-session-changed',refresh);
      window.removeEventListener(ownDisplayNameChanged,refresh);
      window.removeEventListener('auth-user-updated',changedUser);
      document.removeEventListener('visibilitychange',refresh);
    };
  },[pathname]);
  return shellIdentity(readCurrentUser(readChatOwner()),snapshot?.current()?snapshot.name:null);
}
