// Recovered strict DATE validator from sealed 0342688 prerequisite; no timezone conversion.
/** Display only: never reinterpret an editing value, work_date or payroll duration. */
export function calendarDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? value : null;
}

export function validScheduleRange(start: string, end: string): boolean {
  return !!calendarDate(start) && !!calendarDate(end) && start <= end && (Date.parse(end)-Date.parse(start))/86400000 < 31;
}
export function parseProjectSchedule(data:any,scope:{actorId:string;companyId:string;projectId:string;start:string;end:string}) {
  const fail=()=>{throw new Error('Could not load project information. Try again.');};
  if(!validScheduleRange(scope.start,scope.end)||data?.success!==true||data.context?.actorId!==scope.actorId||data.context?.companyId!==scope.companyId||data.context?.projectId!==scope.projectId||data.dateRange?.start!==scope.start||data.dateRange?.end!==scope.end||data.limit!==100||typeof data.hasMore!=='boolean'||!Array.isArray(data.shifts)||data.shifts.length>100||(data.hasMore&&data.shifts.length!==100))return fail();
  const seen=new Set<string>();
  const time=(v:unknown)=>v===null||(typeof v==='string'&&/^(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?|24:00:00(?:\.0{1,6})?)$/.test(v));
  const shifts=data.shifts.map((row:any)=>{
    if(!row||typeof row.id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)||seen.has(row.id)||row.projectId!==scope.projectId||!calendarDate(row.date)||row.date<scope.start||row.date>scope.end||!(row.name===null||typeof row.name==='string')||!time(row.startTime)||!time(row.endTime))return fail();
    seen.add(row.id);return{id:row.id,projectId:row.projectId,name:row.name,date:row.date,startTime:row.startTime,endTime:row.endTime};
  });
  return{shifts,hasMore:data.hasMore as boolean};
}
