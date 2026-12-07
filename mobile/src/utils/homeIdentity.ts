type Profile = {firstName?: string;lastName?: string;profilePic?: string|null};

function httpsAvatar(value:unknown):string|null {
  if (typeof value!=='string' || !value || value.length>2048 || value!==value.trim() || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const url=new URL(value);
    return url.protocol==='https:' && !!url.hostname && !url.username && !url.password && !url.hash ? value:null;
  } catch { return null; }
}
const initial=(text:string)=>Array.from(text)[0]?.toUpperCase()||'';
export function homeIdentity(profile:Profile|null, displayName:string|null) {
  const fallback=(profile?.firstName??'').trim();
  const name=displayName||fallback;
  const initials=displayName
    ? displayName.trim().split(/\s+/u).slice(0,2).map(initial).join('')
    : initial(fallback)+initial((profile?.lastName??'').trim());
  return {name,initials,avatar:httpsAvatar(profile?.profilePic)};
}
