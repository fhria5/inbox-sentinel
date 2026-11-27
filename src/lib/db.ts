import type { Env } from '../types';

export async function audit(env: Env, taskId: string | null, actor: string, action: string, detail: unknown): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO audit_log (id, task_id, actor, action, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(`audit_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`, taskId, actor, action, JSON.stringify(detail ?? null), Date.now()).run();
}

export async function getTask(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM tasks WHERE id=?').bind(id).first();
}

export async function updateTask(env: Env, id: string, status: string, patch: Record<string, string | null>): Promise<void> {
  const sets: string[] = ['status=?', 'updated_at=?'];
  const vals: unknown[] = [status, Date.now()];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k}=?`); vals.push(v); }
  await env.DB.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id=?`).bind(...vals, id).run();
}
