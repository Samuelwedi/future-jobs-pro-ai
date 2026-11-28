import { API_BASE } from './api';
import { captureAuthSession } from './authSession';
import { chatOwnerKey, readChatOwner, type ChatOwner } from './chatSession';

export { chatOwnerKey as projectOwnerKey, readChatOwner as readProjectOwner };
export type ProjectOwner = ChatOwner;
export type ProjectStatus = 'active' | 'on_hold' | 'completed';
export type Project = {
  id: string; name: string; client_name?: string | null; address?: string | null;
  status: ProjectStatus; archived_at: string | null;
  latitude?: number | null; longitude?: number | null; geofence_radius?: number | null;
};
export type RosterMember = Readonly<{id:string; name:string|null; role:string; assigned:boolean}>;
export const canManageProjects = (owner: ProjectOwner) => ['boss', 'manager', 'admin'].includes(owner.role);
const failure = (code: string, message: string, status?: number) => Object.assign(new Error(message), { code, status });
export function readProjects(data: any, archived: boolean): Project[] {
  if (data?.success !== true || !Array.isArray(data.projects)) throw failure('PROJECT_UNCERTAIN', 'Projects could not be verified. Refresh to try again.');
  const ids = new Set<string>();
  for (const p of data.projects) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id) || typeof p.name !== 'string'
      || !['active', 'on_hold', 'completed'].includes(p.status)
      || !(p.archived_at === null || (typeof p.archived_at === 'string' && Number.isFinite(Date.parse(p.archived_at))))
      || Boolean(p.archived_at) !== archived) throw failure('PROJECT_UNCERTAIN', 'Projects could not be verified. Refresh to try again.');
    ids.add(p.id);
  }
  return data.projects;
}
export function readProjectRoster(data: any): RosterMember[] {
  const bad = () => failure('PROJECT_UNCERTAIN', 'Project team could not be verified.');
  if (data?.success !== true || !Array.isArray(data.members)) throw bad();
  const ids = new Set<string>();
  return data.members.map((row: any) => {
    if (!row || typeof row.id !== 'string' || !row.id || ids.has(row.id)
      || (row.name !== null && typeof row.name !== 'string')
      || !['employee','worker','manager','boss','admin'].includes(row.role)
      || typeof row.assigned !== 'boolean') throw bad();
    ids.add(row.id);
    return {id:row.id,name:row.name,role:row.role,assigned:row.assigned};
  });
}

export function confirmedProject(data: any, id?: string, archived?: boolean): boolean {
  try {
    const p = data?.project;
    readProjects({ success: data?.success, projects: [p] }, archived ?? Boolean(p?.archived_at));
    return !id || p.id === id;
  } catch { return false; }
}

export type ProjectSetup = { deadline_date: string | null; work_expectations: string | null };
export type ProjectSetupDiff = Partial<ProjectSetup>;
export function projectSetupDiff(previous: ProjectSetup, proposed: ProjectSetup) {
  const changes: ProjectSetupDiff = {}, expected: ProjectSetupDiff = {};
  for (const key of ['deadline_date', 'work_expectations'] as const) {
    if (previous[key] !== proposed[key]) { changes[key] = proposed[key]; expected[key] = previous[key]; }
  }
  return { changes, expected };
}
function readProjectSetup(data: any): ProjectSetup {
  const value = data?.settings;
  if (data?.success !== true || !value || Array.isArray(value)
    || !(value.deadline_date === null || (typeof value.deadline_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.deadline_date) && value.deadline_date.length === 10))
    || !(value.work_expectations === null || (typeof value.work_expectations === 'string' && [...value.work_expectations].length <= 2000))) {
    throw failure('PROJECT_UNCERTAIN', 'Project settings were not confirmed.');
  }
  return { deadline_date: value.deadline_date, work_expectations: value.work_expectations };
}

// Immutable credentials and auth-generation fences apply before dispatch and
// after both response and body. Unlike the generic api, an old page cannot
// redirect a newer visit on 401/402, even under the same signed-in account.
export function openProjectSession(owner: ProjectOwner, viewCurrent: () => boolean) {
  const captured = Object.freeze({ ...owner });
  const auth = captureAuthSession();
  const isCurrent = () => auth.isCurrent() && viewCurrent() && chatOwnerKey(readChatOwner()) === chatOwnerKey(captured);
  const assertCurrent = () => { if (!isCurrent()) throw failure('PROJECT_STALE', 'The account or page changed.'); };
  async function request(path: string, method = 'GET', body?: unknown, projectRoster = false): Promise<any> {
    assertCurrent();
    if ((method !== 'GET' || projectRoster) && !canManageProjects(captured)) throw failure('PROJECT_ACCESS_CHANGED', 'Manager access is required to change projects.', 403);
    if (navigator.onLine === false) throw failure('PROJECT_NOT_SENT', 'You are offline. Reconnect and try again.');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch(`${API_BASE}${path}`, {
        method, headers: { Authorization: `Bearer ${captured.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(projectRoster ? {'X-Project-Actor':captured.id,'X-Project-Company':captured.companyId} : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: controller.signal, cache: 'no-store',
      });
      assertCurrent();
      const data = await response.json().catch(() => null);
      assertCurrent();
      if (!response.ok) {
        if ([401, 403].includes(response.status)) throw failure('PROJECT_ACCESS_CHANGED', 'Your project access changed. Reopen Projects or sign in again.', response.status);
        if ([400, 402, 404, 413, 415, 422].includes(response.status)) throw failure('PROJECT_NOT_SENT', response.status === 402
          ? 'Project changes require an active subscription.' : String(data?.message || 'This project request was rejected.'), response.status);
        throw failure('PROJECT_UNCERTAIN', 'The project request was not confirmed.', response.status);
      }
      return data;
    } finally { window.clearTimeout(timeout); }
  }
  return {
    isCurrent,
    readRoster: async (projectId: string) => readProjectRoster(await request(`/api/projects/${encodeURIComponent(projectId)}/roster`, 'GET', undefined, true)),
    setRoster: async (projectId: string, memberId: string, assigned: boolean) => {
      const response = await request(`/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(memberId)}`, assigned ? 'PUT' : 'DELETE', undefined, true);
      if (response?.success !== true || response.assigned !== assigned) throw failure('PROJECT_UNCERTAIN', 'Assignment not confirmed.');
    },
    loadSetup: async (id: string) => {
      if (!canManageProjects(captured)) throw failure('PROJECT_ACCESS_CHANGED', 'Manager access is required to view project settings.', 403);
      return readProjectSetup(await request(`/api/projects/${encodeURIComponent(id)}/setup`, 'GET', undefined, true));
    },
    saveSetup: async (id: string, previous: ProjectSetup, proposed: ProjectSetup) => {
      const payload = projectSetupDiff(previous, proposed);
      if (!Object.keys(payload.changes).length) throw failure('PROJECT_NOT_SENT', 'No project settings changed.');
      try {
        return readProjectSetup(await request(`/api/projects/${encodeURIComponent(id)}/setup`, 'PATCH', payload, true));
      } catch (error: any) {
        if (error?.status === 409) throw failure('PROJECT_SETUP_CONFLICT', 'Project settings changed. Reload before saving.', 409);
        throw error;
      }
    },
    list: async (archived: boolean) => readProjects(await request(`/api/projects?archived=${archived}`), archived),
    setArchived: (id: string, archived: boolean) => request(`/api/projects/${encodeURIComponent(id)}${archived ? '' : '/restore'}`, archived ? 'DELETE' : 'POST'),
    save: (id: string | undefined, body: unknown) => request(id ? `/api/projects/${encodeURIComponent(id)}` : '/api/projects', id ? 'PUT' : 'POST', body),
  };
}
