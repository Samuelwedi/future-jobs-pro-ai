function httpsAvatar(value:unknown):string|undefined {
  if (typeof value!=='string' || !value || value.length>2048 || value!==value.trim() || /[\u0000-\u0020\u007f\\]/.test(value)) return;
  try {
    const u=new URL(value);
    if(u.protocol==='https:' && u.hostname && !u.username && !u.password && !u.hash)return value;
  } catch {}
}
const lexical=(value:unknown)=>typeof value==='string'?value.trim():'';
const initial=(value:string)=>Array.from(value)[0]?.toUpperCase()||'';
export function shellIdentity(row:unknown, displayName:string|null) {
  const user=row as {firstName?:unknown;lastName?:unknown;profilePic?:unknown}|null;
  const first=lexical(user?.firstName), last=lexical(user?.lastName);
  const name=displayName||[first,last].filter(Boolean).join(' ');
  const initials=displayName?displayName.trim().split(/\s+/u).slice(0,2).map(initial).join(''):initial(first)+initial(last);
  return { name,initials:initials||'U',avatar:httpsAvatar(user?.profilePic) };
}
