// Phase 2 — Zod schemas. The Pydantic-equivalent layer: every Gemini
// response must pass one of these before it can influence a plan.
// Nothing that fails validation ever reaches execution.
import { z } from 'zod';

export const CategorySchema = z.enum([
  'meeting_request', 'deadline', 'follow_up', 'action_required',
  'informational', 'spam', 'unknown',
]);
export type Category = z.infer<typeof CategorySchema>;

export const ClassificationSchema = z.object({
  category: CategorySchema,
  confidence: z.number().min(0).max(1),
  reason: z.string().max(500),
});
export type Classification = z.infer<typeof ClassificationSchema>;

export const PrioritySchema = z.enum(['low', 'medium', 'high', 'urgent']);
export type Priority = z.infer<typeof PrioritySchema>;

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
// A regex alone accepts 2026-13-45; require a real calendar date.
const realDate = (v: string) => {
  const [y, m, d] = v.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

export const ExtractionSchema = z.object({
  email_id: z.string().min(1).max(200),
  sender: z.string().max(320),
  subject: z.string().max(500),
  intent: CategorySchema,
  task_title: z.string().min(1).max(200),
  description: z.string().max(2000),
  date: z.string().regex(dateRe).refine(realDate, { message: 'date must be a real calendar date' }).nullable(),
  time: z.string().regex(timeRe).nullable(),
  timezone: z.string().min(1).max(64),
  duration_minutes: z.number().int().min(0).max(1440).nullable(),
  deadline: z.string().nullable().refine((v) => v === null || !Number.isNaN(Date.parse(v)), {
    message: 'deadline must be a parseable ISO date-time or null',
  }),
  priority: PrioritySchema,
  required_actions: z.array(z.string().max(300)).max(10),
  ambiguity_flags: z.array(z.string().max(200)).max(10),
  confidence: z.number().min(0).max(1),
  needs_clarification: z.boolean(),
}).refine((e) => {
  // A meeting/deadline with no date at all must ask, never guess.
  if ((e.intent === 'meeting_request' || e.intent === 'deadline') && e.date === null && e.deadline === null) {
    return e.needs_clarification === true;
  }
  return true;
}, { message: 'meeting/deadline without any date must need clarification' });
export type Extraction = z.infer<typeof ExtractionSchema>;

export const PlanToolSchema = z.enum([
  'calendar.check_conflict', 'calendar.create_event', 'gmail.create_draft', 'none',
]);
export type PlanTool = z.infer<typeof PlanToolSchema>;

export const PlanStepSchema = z.object({
  order: z.number().int().min(1),
  description: z.string().min(1).max(500),
  tool: PlanToolSchema,
  args: z.record(z.string(), z.unknown()),
  expected_result: z.string().min(1).max(500),
});

export const StructuredPlanSchema = z.object({
  task_id: z.string().min(1),
  objective: z.string().min(1).max(500),
  steps: z.array(PlanStepSchema).min(1).max(8),
  required_tools: z.array(PlanToolSchema),
  policy_requirements: z.array(z.string().max(300)).min(1),
  expected_results: z.array(z.string().max(500)).min(1),
  verification_requirements: z.array(z.string().max(500)).min(1),
  requires_approval: z.boolean(),
});
export type StructuredPlan = z.infer<typeof StructuredPlanSchema>;

export const Phase2StateSchema = z.enum([
  'RECEIVED', 'CLASSIFYING', 'EXTRACTING', 'PLANNING',
  'READY', 'NEEDS_CLARIFICATION', 'FAILED',
]);
export type Phase2State = z.infer<typeof Phase2StateSchema>;
