import express, { Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { PoolClient, QueryResult } from 'pg';
import { pool } from '../config/database';
import { verifyToken } from '../utils/auth';
import { parseProjectSetupChanges } from '../utils/projectSetupValidation';

const router = express.Router();
const projectManagers = new Set(['boss', 'manager', 'admin']);

type Actor = { id: string; companyId: string; role: string };

async function actor(req: Request, client?: PoolClient): Promise<Actor> {
  const decoded = verifyToken(req);
  const result = await (client || pool).query(
    'SELECT id, company_id, role FROM users WHERE id = $1 AND COALESCE(is_active, TRUE) = TRUE' + (client ? ' FOR UPDATE' : ''),
    [decoded.id],
  );
  if (!result.rowCount || !result.rows[0].company_id) {
    const error: any = new Error('Your user is not assigned to an active company');
    error.status = 401;
    throw error;
  }
  return {
    id: String(result.rows[0].id),
    companyId: String(result.rows[0].company_id),
    role: String(result.rows[0].role || ''),
  };
}

function requireProjectManager(current: Actor): void {
  if (!projectManagers.has(current.role)) {
    const error: any = new Error('Manager access is required to change projects');
    error.status = 403;
    throw error;
  }
}

// Lock the current user until commit so role, company and active state cannot
// change between authorization and a project write. UPDATE locks the project row.
async function managedWrite(req: Request, write: (client: PoolClient, current: Actor) => Promise<QueryResult>, readCommitted = false): Promise<QueryResult> {
  const client = await pool.connect();
  try {
    await client.query(readCommitted ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN');
    const current = await actor(req, client);
    requireProjectManager(current);
    const result = await write(client, current);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

function sendError(res: Response, error: any): void {
  const message = String(error?.message || 'Project request failed');
  const status = Number(error?.status) || (/token|authenticated|active company/i.test(message) ? 401 : 500);
  res.status(status).json({ success: false, message });
}

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    const directory = './uploads/projects';
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
    callback(null, directory);
  },
  filename: (_req, file, callback) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    callback(null, unique + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const allowed = /^(application\/pdf|image\/|text\/plain|application\/(msword|vnd\.|zip))/i.test(file.mimetype);
    if (allowed) callback(null, true);
    else callback(new Error('Unsupported project attachment type'));
  },
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    const archived = req.query.archived;
    if (archived !== undefined && archived !== 'true' && archived !== 'false') {
      return res.status(400).json({ success: false, message: 'archived must be true or false' });
    }
    const result = await pool.query(
      `SELECT id, name, client_name, address, latitude, longitude,
              COALESCE(geofence_radius, 100) AS geofence_radius,
              COALESCE(status, 'active') AS status, archived_at
       FROM projects WHERE company_id = $1 AND (archived_at IS NOT NULL) = $2
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, name`,
      [current.companyId, archived === 'true'],
    );
    res.json({ success: true, projects: result.rows });
  } catch (error: any) {
    sendError(res, error);
  }
});

router.get('/:id/hub-overview', async (req, res) => {
  res.set('Cache-Control','no-store');
  const actorId = req.get('X-Project-Actor'), companyId = req.get('X-Project-Company');
  const projectId = String(req.params.id);
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!actorId || !companyId || !id.test(actorId) || !id.test(companyId) || !id.test(projectId))
    return res.status(400).json({success:false,message:'Invalid project scope'});
  const matches = () => {const token = verifyToken(req);return token.id===actorId && token.companyId===companyId;};
  try {
    if (!matches()) return res.status(403).json({success:false,message:'Project access unavailable'});
    const r = await pool.query(`SELECT p.id,p.name,p.archived_at IS NOT NULL AS archived
      FROM users u JOIN projects p ON p.company_id=u.company_id
      WHERE u.id=$1 AND u.company_id=$2 AND COALESCE(u.is_active,TRUE)=TRUE AND p.id=$3`,
      [actorId,companyId,projectId]);
    if (!r.rows[0] || !matches()) return res.status(403).json({success:false,message:'Project access unavailable'});
    res.json({success:true,context:{actorId,companyId,projectId},project:r.rows[0]});
  } catch (e) {
    // Return a bounded error; no membership or database details leak.
    try { if (!matches()) return res.status(403).json({success:false,message:'Project access unavailable'}); }
    catch { return res.status(401).json({success:false,message:'Not authenticated'}); }
    return res.status(503).json({success:false,message:'Project access unavailable'});
  }
});
router.get('/active', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    const result = await pool.query(
      `SELECT id, name, client_name, address, latitude, longitude,
              COALESCE(geofence_radius, 100) AS geofence_radius, status
       FROM projects WHERE company_id = $1 AND status = 'active' AND archived_at IS NULL ORDER BY name`,
      [current.companyId],
    );
    res.json({ success: true, projects: result.rows });
  } catch (error: any) {
    sendError(res, error);
  }
});

// Keep these manager-only settings out of legacy project list/update responses.
const setupKeys = ['deadline_date', 'work_expectations'] as const;

function setupError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

function requireSetupScope(req: Request, current: Actor) {
  if(req.get('X-Project-Actor')!==current.id || req.get('X-Project-Company')!==current.companyId){
    throw setupError(403,'Project account changed. Reopen the project.');
  }
}
async function lockSetupProject(client: PoolClient, projectId: string, companyId: string) {
  // Use a separate statement before reading the side table. A blocked waiter
  // then reads fresh settings at READ COMMITTED, even if only the side table changed.
  const project = await client.query(
    'SELECT id FROM projects WHERE id = $1 AND company_id = $2 AND archived_at IS NULL FOR UPDATE',
    [projectId, companyId],
  );
  if (!project.rowCount) throw setupError(404, 'Project not found');
}

async function readProjectSetup(client: PoolClient, projectId: string, companyId: string): Promise<QueryResult> {
  const result = await client.query(
    `SELECT to_char(s.deadline_date, 'YYYY-MM-DD') AS deadline_date, s.work_expectations
     FROM projects p
     LEFT JOIN project_setup_settings s ON s.project_id = p.id AND s.company_id = p.company_id
     WHERE p.id = $1 AND p.company_id = $2 AND p.archived_at IS NULL`,
    [projectId, companyId],
  );
  if (!result.rowCount) throw setupError(404, 'Project not found');
  return result;
}

function sendSetupError(res: Response, error: any) {
  if (error?.code === '42P01') return sendError(res, setupError(503, 'Project settings are unavailable'));
  if (!error?.status && error?.code) return sendError(res, setupError(500, 'Project settings request failed'));
  return sendError(res, error);
}

router.get('/:id/setup', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const projectId = String(req.params.id);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId)) throw setupError(404, 'Project not found');
    const result = await managedWrite(req, async (client, current) => {
      requireSetupScope(req,current);
      await lockSetupProject(client, projectId, current.companyId);
      return readProjectSetup(client, projectId, current.companyId);
    }, true);
    res.json({ success: true, settings: result.rows[0] });
  } catch (error) {
    sendSetupError(res, error);
  }
});

router.patch('/:id/setup', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const projectId = String(req.params.id);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId)) throw setupError(404, 'Project not found');
    const result = await managedWrite(req, async (client, current) => {
      requireSetupScope(req,current);
      const { changes, expected } = parseProjectSetupChanges(req.body?.changes, req.body?.expected);
      const changedKeys = setupKeys.filter(key => changes[key] !== undefined);
      if (!changedKeys.length) throw setupError(400, 'No project settings to change');
      await lockSetupProject(client, projectId, current.companyId);
      const snapshot = await readProjectSetup(client, projectId, current.companyId);
      const actual = snapshot.rows[0];
      if (changedKeys.some(key => actual[key] !== expected[key])) {
        throw setupError(409, 'Project settings changed. Reload before saving.');
      }
      const date = changes.deadline_date === undefined ? actual.deadline_date : changes.deadline_date;
      const expectations = changes.work_expectations === undefined ? actual.work_expectations : changes.work_expectations;
      if (date === null && expectations === null) {
        await client.query('DELETE FROM project_setup_settings WHERE project_id = $1 AND company_id = $2', [projectId, current.companyId]);
        return readProjectSetup(client, projectId, current.companyId);
      }
      const saved = await client.query(
        `INSERT INTO project_setup_settings (project_id, company_id, deadline_date, work_expectations)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, company_id) DO UPDATE
         SET deadline_date = EXCLUDED.deadline_date, work_expectations = EXCLUDED.work_expectations
         WHERE project_setup_settings.company_id = EXCLUDED.company_id
         RETURNING to_char(deadline_date, 'YYYY-MM-DD') AS deadline_date, work_expectations`,
        [projectId, current.companyId, date, expectations],
      );
      if (!saved.rowCount) throw setupError(404, 'Project not found');
      return saved;
    }, true);
    res.json({ success: true, settings: result.rows[0] });
  } catch (error) {
    sendSetupError(res, error);
  }
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    requireProjectManager(current);
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Project name is required' });
    const result = await managedWrite(req, (client, current) => client.query(
      `INSERT INTO projects
       (company_id, name, client_name, address, latitude, longitude, geofence_radius, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        current.companyId,
        name,
        String(req.body?.client_name || '').trim() || null,
        String(req.body?.address || '').trim() || null,
        req.body?.latitude || null,
        req.body?.longitude || null,
        Number(req.body?.geofence_radius) || 100,
        ['active', 'on_hold', 'completed'].includes(req.body?.status) ? req.body.status : 'active',
      ],
    ));
    res.status(201).json({ success: true, project: result.rows[0] });
  } catch (error: any) {
    sendError(res, error);
  }
});

function rosterError(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

const rosterId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const rosterRoles = ['employee', 'worker', 'manager', 'boss', 'admin'];

function sendRosterError(res: Response, error: any): void {
  if (error?.code === '40P01' || error?.code === '40001') {
    res.status(409).json({ success: false, message: 'Project team changed. Refresh before trying again.' });
  } else if (error?.status === 401 || error?.status === 403 || error?.status === 404) {
    sendError(res, error);
  } else if (/token|authenticated/i.test(String(error?.message))) {
    res.status(401).json({ success: false, message: 'Sign in to manage the project team.' });
  } else {
    res.status(503).json({ success: false, message: 'Project team is unavailable. Try again later.' });
  }
}

async function findRosterProject(req: Request, client: PoolClient, current: Actor, id: string, writing: boolean) {
  if (req.get('X-Project-Actor') !== current.id || req.get('X-Project-Company') !== current.companyId) {
    rosterError(403, 'Project team account changed');
  }
  const project = await client.query(
    'SELECT id FROM projects WHERE id=$1 AND company_id=$2 AND archived_at IS NULL ' + (writing ? 'FOR UPDATE' : 'FOR SHARE'),
    [id, current.companyId],
  );
  if (!project.rowCount) rosterError(404, 'Project not found');
}

router.get('/:id/roster', async (req, res) => {
  const id = String(req.params.id);
  if (!rosterId.test(id)) return res.status(404).json({ success: false, message: 'Project not found' });
  try {
    const result = await managedWrite(req, async (client, current) => {
      await findRosterProject(req, client, current, id, false);
      return client.query(
        `SELECT u.id, COALESCE(NULLIF(BTRIM(u.full_name), ''), NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')) AS name,
                LOWER(u.role) AS role, (r.user_id IS NOT NULL) AS assigned
           FROM users u LEFT JOIN project_roster r ON r.user_id=u.id AND r.company_id=u.company_id AND r.project_id=$2
          WHERE u.company_id=$1 AND COALESCE(u.is_active, TRUE) AND LOWER(u.role)=ANY($3::text[])
          ORDER BY (r.user_id IS NOT NULL) DESC, name NULLS LAST, u.id`,
        [current.companyId, id, rosterRoles],
      );
    });
    res.set('Cache-Control', 'private, no-store').json({ success: true, members: result.rows });
  } catch (error) { sendRosterError(res, error); }
});

async function changeRoster(req: Request, res: Response, add: boolean) {
  const id = String(req.params.id), userId = String(req.params.userId);
  if (!rosterId.test(id) || !rosterId.test(userId)) {
    return res.status(404).json({ success: false, message: 'Project or team member not found' });
  }
  try {
    await managedWrite(req, async (client, current) => {
      await findRosterProject(req, client, current, id, true);
      if (!add) {
        return client.query('DELETE FROM project_roster WHERE company_id=$1 AND project_id=$2 AND user_id=$3',
          [current.companyId, id, userId]);
      }
      const target = await client.query(
        `SELECT id FROM users WHERE id=$1 AND company_id=$2 AND COALESCE(is_active, TRUE)
          AND LOWER(role)=ANY($3::text[]) FOR SHARE`, [userId, current.companyId, rosterRoles],
      );
      if (!target.rowCount) rosterError(404, 'Team member not found');
      return client.query(
        'INSERT INTO project_roster (company_id, project_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [current.companyId, id, userId],
      );
    });
    res.set('Cache-Control', 'private, no-store').json({ success: true, assigned: add });
  } catch (error) { sendRosterError(res, error); }
}

router.put('/:id/roster/:userId', (req, res) => changeRoster(req, res, true));
router.delete('/:id/roster/:userId', (req, res) => changeRoster(req, res, false));

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    requireProjectManager(current);
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Project name is required' });
    if (req.body?.status !== undefined && !['active', 'on_hold', 'completed'].includes(req.body.status)) {
      return res.status(400).json({ success: false, message: 'Invalid project status' });
    }
    const status = req.body?.status ?? null;
    const result = await managedWrite(req, (client, current) => client.query(
      `UPDATE projects SET name = $1, client_name = $2, address = $3,
              latitude = $4, longitude = $5, geofence_radius = $6, status = COALESCE($7, status)
       WHERE id = $8 AND company_id = $9 RETURNING *`,
      [
        name,
        String(req.body?.client_name || '').trim() || null,
        String(req.body?.address || '').trim() || null,
        req.body?.latitude || null,
        req.body?.longitude || null,
        Number(req.body?.geofence_radius) || 100,
        status,
        String(req.params.id),
        current.companyId,
      ],
    ));
    if (!result.rowCount) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, project: result.rows[0] });
  } catch (error: any) {
    sendError(res, error);
  }
});

router.put('/:id/geofence', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    requireProjectManager(current);
    const result = await managedWrite(req, (client, current) => client.query(
      `UPDATE projects SET latitude = $1, longitude = $2, geofence_radius = $3
       WHERE id = $4 AND company_id = $5 RETURNING *`,
      [req.body?.latitude, req.body?.longitude, Number(req.body?.geofence_radius) || 100, String(req.params.id), current.companyId],
    ));
    if (!result.rowCount) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, project: result.rows[0] });
  } catch (error: any) {
    sendError(res, error);
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    requireProjectManager(current);
    const result = await managedWrite(req, (client, current) => client.query(
      `UPDATE projects SET archived_at = COALESCE(archived_at, CURRENT_TIMESTAMP)
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [String(req.params.id), current.companyId],
    ));
    if (!result.rowCount) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, message: 'Project archived', project: result.rows[0] });
  } catch (error: any) {
    sendError(res, error);
  }
});

router.post('/:id/restore', async (req: Request, res: Response) => {
  try {
    const result = await managedWrite(req, (client, current) => client.query(
      `UPDATE projects SET archived_at = NULL
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [String(req.params.id), current.companyId],
    ));
    if (!result.rowCount) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, message: 'Project restored', project: result.rows[0] });
  } catch (error: any) { sendError(res, error); }
});

router.post('/:id/attachments', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const current = await actor(req);
    requireProjectManager(current);
    const projectId = String(req.params.id);
    const project = await pool.query(
      'SELECT id FROM projects WHERE id = $1 AND company_id = $2',
      [projectId, current.companyId],
    );
    if (!project.rowCount) return res.status(404).json({ success: false, message: 'Project not found' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    await pool.query(
      `INSERT INTO project_attachments (project_id, file_name, file_path, file_size, mime_type)
       VALUES ($1, $2, $3, $4, $5)`,
      [projectId, req.file.originalname, req.file.path, req.file.size, req.file.mimetype],
    );
    res.status(201).json({ success: true, message: 'File uploaded' });
  } catch (error: any) {
    sendError(res, error);
  }
});

export default router;
