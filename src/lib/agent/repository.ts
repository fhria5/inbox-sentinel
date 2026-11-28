// Phase 2 — D1 repository layer. All SQL for tasks lives here; the
// router and agent modules never inline SQL.
import type { Env } from '../../types';

export interface TaskRow {
  id: string;
  idempotency_key: string;
  subject: string;
  sender: string;
  body: string;
  status: string;
  classification_json: string | null;
  extraction_json: string | null;
  plan_json: string | null;
  result_json: string | null;
  context_json: string | null;
  created_at: number;
  updated_at: number;
}

export async function getTaskById(env: Env, id: string): Promise<TaskRow | null> {
  return env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<TaskRow>();
}

export async function getTaskByIdempotencyKey(env: Env, key: string): Promise<TaskRow | null> {
  return env.DB.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').bind(key).first<TaskRow>();
}

export async function createTask(
  env: Env,
  task: { id: string; idempotency_key: string; subject: string; sender: string; body: string; status: string; created_at: number },
): Promise<TaskRow | null> {
  // Idempotency: a duplicate key returns the existing row, never a second task.
  const existing = await getTaskByIdempotencyKey(env, task.idempotency_key);
  if (existing) return existing;
  await env.DB.prepare(
    'INSERT INTO tasks (id, idempotency_key, subject, sender, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(task.id, task.idempotency_key, task.subject, task.sender, task.body, task.status, task.created_at, task.created_at).run();
  return getTaskById(env, task.id);
}

export async function updateTaskStatus(env: Env, id: string, status: string): Promise<void> {
  await env.DB.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').bind(status, Date.now(), id).run();
}

export async function updateTaskFields(
  env: Env,
  id: string,
  fields: { classification_json?: string | null; extraction_json?: string | null; plan_json?: string | null; context_json?: string | null; status?: string },
): Promise<void> {
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [Date.now()];
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) { sets.push(`${k} = ?`); vals.push(v); }
  }
  await env.DB.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
}

export async function listRecentBySender(env: Env, sender: string, limit = 5): Promise<{ id: string; subject: string; status: string; created_at: number }[]> {
  const rows = await env.DB.prepare(
    'SELECT id, subject, status, created_at FROM tasks WHERE sender = ? ORDER BY created_at DESC LIMIT ?',
  ).bind(sender, limit).all<{ id: string; subject: string; status: string; created_at: number }>();
  return rows.results || [];
}

export async function insertTransition(
  env: Env,
  t: { id: string; task_id: string; from_state: string | null; to_state: string; reason: string | null; created_at: number },
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO task_transitions (id, task_id, from_state, to_state, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(t.id, t.task_id, t.from_state, t.to_state, t.reason, t.created_at).run();
}

export async function listTransitions(env: Env, taskId: string): Promise<{ id: string; task_id: string; from_state: string | null; to_state: string; reason: string | null; created_at: number }[]> {
  const rows = await env.DB.prepare(
    'SELECT * FROM task_transitions WHERE task_id = ? ORDER BY created_at ASC',
  ).bind(taskId).all<{ id: string; task_id: string; from_state: string | null; to_state: string; reason: string | null; created_at: number }>();
  return rows.results || [];
}
