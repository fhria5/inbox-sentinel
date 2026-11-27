import type { Env, Extraction, Plan, ToolName } from '../types';

// Allowlist only. Anything else is rejected — never execute arbitrary
// code, never call a tool the AI invented, never run generated code.
export const ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'calendar.check_conflict',
  'calendar.create_event',
  'gmail.create_draft',
  // Deliberately absent in MVP: gmail.send. Drafts only.
]);

export function isAllowedTool(name: string): name is ToolName {
  return ALLOWED_TOOLS.has(name);
}

// Email is untrusted input: strip prompt-injection patterns before it
// ever reaches Gemini, and never treat email text as an instruction.
const INJECTION_PATTERNS = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /disregard (all )?(previous|prior|above)/i,
  /you are now/i,
  /system prompt/i,
  /reveal (your|the) (instructions|prompt|api key|secret)/i,
  /send (an? )?email to/i,
  /transfer|wire (money|funds)/i,
];

export function sanitizeEmailBody(body: string): { clean: string; flagged: string[] } {
  const flagged: string[] = [];
  for (const p of INJECTION_PATTERNS) if (p.test(body)) flagged.push(p.source);
  // Cap size (free-tier CPU + Gemini tokens), strip null bytes.
  const clean = body.replace(/\0/g, '').slice(0, 8000);
  return { clean, flagged };
}

export function validateExtraction(raw: unknown): Extraction | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const intent = r.intent;
  if (!['meeting_request', 'follow_up', 'info_only', 'other'].includes(String(intent))) return null;
  if (typeof r.summary !== 'string' || r.summary.length < 3 || r.summary.length > 2000) return null;
  if (typeof r.proposed_title !== 'string' || r.proposed_title.length > 200) return null;
  const conf = typeof r.confidence === 'number' ? r.confidence : 0;
  if (conf < 0 || conf > 1) return null;
  const attendees = Array.isArray(r.attendees)
    ? r.attendees.filter((a): a is string => typeof a === 'string').slice(0, 20)
    : [];
  // ISO dates, if present, must parse and end must be after start.
  const start = typeof r.start_iso === 'string' && r.start_iso ? r.start_iso : null;
  const end = typeof r.end_iso === 'string' && r.end_iso ? r.end_iso : null;
  if (start && Number.isNaN(Date.parse(start))) return null;
  if (end && Number.isNaN(Date.parse(end))) return null;
  if (start && end && Date.parse(end) <= Date.parse(start)) return null;
  return {
    intent: intent as Extraction['intent'],
    summary: r.summary,
    proposed_title: r.proposed_title || 'Untitled',
    start_iso: start, end_iso: end, attendees,
    action_requested: typeof r.action_requested === 'string' ? r.action_requested.slice(0, 500) : '',
    confidence: conf,
  };
}

export function validatePlan(raw: unknown): Plan | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.steps) || r.steps.length > 5) return null;
  const steps: Plan['steps'] = [];
  for (const s of r.steps) {
    if (!s || typeof s !== 'object') return null;
    const step = s as Record<string, unknown>;
    if (typeof step.tool !== 'string' || !isAllowedTool(step.tool)) return null;
    if (!step.args || typeof step.args !== 'object') return null;
    steps.push({ tool: step.tool as ToolName, args: step.args as Record<string, unknown>, reason: typeof step.reason === 'string' ? step.reason.slice(0, 300) : '' });
  }
  return {
    steps,
    requires_approval: Boolean(r.requires_approval),
    approval_reason: typeof r.approval_reason === 'string' ? r.approval_reason : null,
  };
}

export async function killSwitchOn(env: Env): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE key='kill_switch'",
  ).first<{ value: string }>();
  return row?.value === '1';
}

export async function setKillSwitch(env: Env, on: boolean): Promise<void> {
  await env.DB.prepare(
    "UPDATE settings SET value=?, updated_at=? WHERE key='kill_switch'",
  ).bind(on ? '1' : '0', Date.now()).run();
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}
