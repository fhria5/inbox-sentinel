// Phase 2 — context manager.
// Builds the bounded context the classifier/extractor/planner may see:
// the task itself, recent history from the same sender, and the
// configured timezone/reference time. Everything is size-capped; the
// context never contains secrets and never exceeds its budget.
import type { Env } from '../../types';
import { listRecentBySender } from './repository.js';

export interface AgentContext {
  timezone: string;
  reference_time_iso: string;
  sender: string;
  recent_task_count: number;
  recent_tasks: { id: string; subject: string; status: string }[];
  text: string;
}

const MAX_CONTEXT_CHARS = 2000;
const MAX_BODY_CHARS = 8000;

export function getTimezone(env: Env): string {
  return env.TIMEZONE || 'Asia/Makassar';
}

export async function buildContext(
  env: Env,
  task: { id: string; sender: string; subject: string; body: string; created_at: number },
): Promise<AgentContext> {
  const timezone = getTimezone(env);
  const recent = await listRecentBySender(env, task.sender, 5);
  const others = recent.filter((r) => r.id !== task.id).slice(0, 5);
  const lines = [
    `Timezone: ${timezone}`,
    `Reference time: ${new Date(task.created_at).toISOString()} (${timezone})`,
    `Sender: ${task.sender}`,
    `Subject: ${task.subject.slice(0, 200)}`,
    `Recent tasks from this sender (${others.length}):`,
    ...others.map((r) => `- ${r.subject.slice(0, 120)} [${r.status}]`),
  ];
  const text = lines.join('\n').slice(0, MAX_CONTEXT_CHARS);
  return {
    timezone,
    reference_time_iso: new Date(task.created_at).toISOString(),
    sender: task.sender,
    recent_task_count: others.length,
    recent_tasks: others,
    text,
  };
}

export function boundedBody(body: string): string {
  return body.slice(0, MAX_BODY_CHARS);
}
