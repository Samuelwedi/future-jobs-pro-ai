import { Request, Response } from 'express';
import { pool } from '../config/database';
import { verifyToken } from '../utils/auth';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function day(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0,4) === '0000') return null;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value ? date.getTime() : null;
}

/** Read-only subset of existing company-wide shifts. No recurrence expansion or clock intent. */
export async function projectScheduleRead(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const { start, end, expectedActorId, expectedCompanyId } = req.query;
  const projectId = req.params.projectId;
  const first = day(start), last = day(end);
  if (typeof projectId !== 'string' || !uuid.test(projectId)
    || typeof expectedActorId !== 'string' || !uuid.test(expectedActorId)
    || typeof expectedCompanyId !== 'string' || !uuid.test(expectedCompanyId)
    || first === null || last === null || last < first || last - first > 30 * 86400000) {
    return res.status(400).json({ success:false, message:'Invalid project schedule range or scope' });
  }
  let actorId: string;
  try { const token = verifyToken(req); actorId = String(token.id); if (token.companyId !== expectedCompanyId) return res.status(403).json({success:false,message:"Access unavailable"}); }
  catch { return res.status(401).json({ success:false, message:'Not authenticated' }); }
  if (actorId !== expectedActorId) return res.status(403).json({ success:false, message:'Access unavailable' });
  try {
    const actor = await pool.query('SELECT company_id FROM users WHERE id = $1 AND COALESCE(is_active, TRUE) = TRUE', [actorId]);
    const companyId = actor.rows[0]?.company_id;
    if (!companyId) return res.status(401).json({ success:false, message:'Not authenticated' });
    if (String(companyId) !== expectedCompanyId) return res.status(403).json({ success:false, message:'Access unavailable' });
    const project = await pool.query('SELECT id FROM projects WHERE id = $1 AND company_id = $2', [projectId, companyId]);
    if (!project.rowCount) return res.status(403).json({ success:false, message:'Access unavailable' });
    const result = await pool.query(`SELECT s.id, s.project_id, s.name, s.date::date::text AS date,
      s.start_time::text AS start_time, s.end_time::text AS end_time
      FROM shifts s JOIN projects p ON p.id = s.project_id
      WHERE p.id = $1 AND p.company_id = $2 AND s.date::date >= $3::date AND s.date::date <= $4::date
      ORDER BY s.date, s.start_time, s.id LIMIT 101`, [projectId,companyId,start,end]);
    // Include the sentinel in the final fence: even hasMore must not reveal a revoked row.
    const finalScope = await pool.query(`SELECT u.id FROM users u
      WHERE u.id = $1 AND u.company_id = $2 AND COALESCE(u.is_active, TRUE) = TRUE
      AND EXISTS (SELECT 1 FROM projects p WHERE p.id = $3 AND p.company_id = u.company_id)
      AND NOT EXISTS (SELECT 1 FROM unnest($4::text[]) AS requested(id)
        WHERE NOT EXISTS (SELECT 1 FROM shifts s JOIN projects p ON p.id = s.project_id
          WHERE s.id::text = requested.id AND s.project_id = $3 AND p.company_id = u.company_id))`,
      [actorId,companyId,projectId,result.rows.map(row => String(row.id))]);
    let tokenCurrent = false;
    try { const token=verifyToken(req); tokenCurrent = String(token.id) === actorId && token.companyId === companyId; } catch {}
    if (!finalScope.rowCount || !tokenCurrent) return res.status(403).json({ success:false, message:'Access unavailable' });
    return res.json({ success:true, context:{actorId,companyId,projectId}, dateRange:{start,end},
      shifts:result.rows.slice(0,100).map(row => ({ id:row.id,projectId:row.project_id,name:row.name,
        date:row.date,startTime:row.start_time,endTime:row.end_time })),hasMore:result.rows.length>100,limit:100 });
  } catch { return res.status(500).json({ success:false, message:'Could not read project schedule' }); }
}
