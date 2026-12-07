import { useCallback, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { api } from '../services/api';
import { openMobileDisplayProfile } from '../services/displayProfile';

type Owner={id:string;companyId:string;role:string};
type NameSnapshot={guard:()=>boolean;name:string|null};

// Own presentation is deliberately not written to auth or payroll records.
export function useOwnDisplayName(owner:Owner|null, isLogoutPending:()=>boolean) {
  const id=owner?.id, company=owner?.companyId, role=owner?.role;
  const key=id&&company&&role?JSON.stringify([id,company,role]):null;
  const currentOwner=useRef(key);currentOwner.current=key;
  const logoutFence=useRef(isLogoutPending);logoutFence.current=isLogoutPending;
  const requested=useRef<(()=>void)|null>(null);
  const [snapshot,setSnapshot]=useState<NameSnapshot|null>(null);
  useFocusEffect(useCallback(()=>{
    if(!id||!company||!key || logoutFence.current())return;
    const sessionCurrent=api.captureSessionGuard();
    let focused=true, generation=0;
    const refresh=()=>{
      const revision=++generation;
      setSnapshot(null);
      const current=()=>focused && generation===revision && currentOwner.current===key
        && AppState.currentState==='active' && !logoutFence.current() && sessionCurrent();
      if(!current())return;
      void api.captureAttachmentSession(id,company).then(session=>{
        if(!current())return;
        return openMobileDisplayProfile(api,session,current).read();
      }).then(result=>{
        if(current() && result?.kind==='profile')setSnapshot({guard:current,name:result.profile.displayName});
      }).catch(()=>{}); // Display name is a presentation feature; fall back on unavailable preview.
    };
    requested.current=refresh;
    const state=AppState.addEventListener('change',refresh);
    refresh();
    return ()=>{
      focused=false;generation++;state.remove();
      if(requested.current===refresh)requested.current=null;
    };
  },[id,company,key]));
  return {
    displayName:snapshot?.guard()?snapshot.name:null,
    refreshDisplayName:()=>requested.current?.(),
  };
}
