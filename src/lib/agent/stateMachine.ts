// Phase 2 — task state machine.
// RECEIVED -> CLASSIFYING -> EXTRACTING -> PLANNING -> READY
// Any stage can go to NEEDS_CLARIFICATION (ambiguous input) or FAILED
// (validation/processing error). READY and NEEDS_CLARIFICATION are
// terminal for the agent run; FAILED is terminal for that attempt.
// Every transition is persisted in task_transitions AND audited.
import type { Env } from '../../types';
import type { Phase2State } from './schemas.js';
import { getTaskById, insertTransition, updateTaskStatus } from './repository.js';
import { audit } from '../db.js';
import { newId } from '../safety.js';

const ALLOWED: Record<Phase2State, Phase2State[]> = {
  RECEIVED: ['CLASSIFYING', 'FAILED'],
  CLASSIFYING: ['EXTRACTING', 'NEEDS_CLARIFICATION', 'FAILED'],
  EXTRACTING: ['PLANNING', 'NEEDS_CLARIFICATION', 'FAILED'],
  PLANNING: ['READY', 'NEEDS_CLARIFICATION', 'FAILED'],
  READY: [],
  NEEDS_CLARIFICATION: [],
  FAILED: [],
};

// Phase 1 used lowercase statuses; map them to the Phase 2 state space.
export function normalizeState(status: string): Phase2State | null {
  const map: Record<string, Phase2State> = {
    received: 'RECEIVED', extracted: 'EXTRACTING', planned: 'PLANNING',
    awaiting_approval: 'PLANNING', executed: 'READY', verified: 'READY',
    blocked: 'FAILED', failed: 'FAILED',
    RECEIVED: 'RECEIVED', CLASSIFYING: 'CLASSIFYING', EXTRACTING: 'EXTRACTING',
    PLANNING: 'PLANNING', READY: 'READY', NEEDS_CLARIFICATION: 'NEEDS_CLARIFICATION', FAILED: 'FAILED',
  };
  return map[status] ?? null;
}

export function canTransition(from: Phase2State, to: Phase2State): boolean {
  return ALLOWED[from]?.includes(to) ?? false;
}

export async function transition(
  env: Env,
  taskId: string,
  to: Phase2State,
  reason: string | null,
): Promise<{ ok: boolean; from: Phase2State | null; error?: string }> {
  const task = await getTaskById(env, taskId);
  if (!task) return { ok: false, from: null, error: 'task_not_found' };
  const from = normalizeState(task.status);
  if (!from) return { ok: false, from: null, error: `unknown_state:${task.status}` };
  if (from === to) return { ok: true, from };
  if (!canTransition(from, to)) {
    return { ok: false, from, error: `illegal_transition:${from}->${to}` };
  }
  await insertTransition(env, { id: newId('tr'), task_id: taskId, from_state: from, to_state: to, reason, created_at: Date.now() });
  await updateTaskStatus(env, taskId, to);
  await audit(env, taskId, 'state_machine', `state:${from}->${to}`, { reason });
  return { ok: true, from };
}
