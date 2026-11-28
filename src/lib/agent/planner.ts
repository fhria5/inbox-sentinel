// Phase 2 — autonomous planner (structured, deterministic, reproducible).
// The planner produces a plan and NOTHING else: it never calls tools,
// never sends email, never creates calendar events. Execution is a
// separate, approval-gated phase (Phase 3+). Plans are validated with
// Zod before they are returned or stored.
import type { Classification, Extraction, StructuredPlan } from './schemas.js';
import { StructuredPlanSchema } from './schemas.js';

const BASE_POLICY = [
  'Approval is required before any external action (calendar event or email draft).',
  'Never send email automatically; drafts only.',
  'Check the kill switch before execution; halt if it is on.',
  'Verify every claimed side effect independently; never report unverified work as done.',
];

export function buildStructuredPlan(
  taskId: string,
  classification: Classification,
  extraction: Extraction,
): StructuredPlan {
  const intent = extraction.intent;
  const title = extraction.task_title;
  const when = extraction.date ? `${extraction.date}${extraction.time ? ' ' + extraction.time : ''} (${extraction.timezone})` : 'date/time not yet confirmed';

  if (extraction.needs_clarification || intent === 'unknown' || intent === 'spam') {
    const plan: StructuredPlan = {
      task_id: taskId,
      objective: `Clarify the request "${title}" before any action`,
      steps: [
        { order: 1, description: `Draft a clarification reply asking for the missing information (${extraction.ambiguity_flags.join('; ') || 'unclear request'})`, tool: 'gmail.create_draft', args: { to: extraction.sender, subject: `Re: ${title}` }, expected_result: 'A draft clarification reply exists; nothing is sent' },
        { order: 2, description: 'Wait for the sender reply; do not proceed on guessed facts', tool: 'none', args: {}, expected_result: 'No further action until the sender clarifies' },
      ],
      required_tools: ['gmail.create_draft'],
      policy_requirements: [...BASE_POLICY, 'Do not invent the missing date, time, or participants.'],
      expected_results: ['Clarification draft ready for human approval', 'No calendar or email side effect'],
      verification_requirements: ['Draft content matches only facts stated in the email', 'Ambiguity flags are recorded on the task'],
      requires_approval: true,
    };
    return StructuredPlanSchema.parse(plan);
  }

  if (intent === 'meeting_request') {
    const plan: StructuredPlan = {
      task_id: taskId,
      objective: `Schedule "${title}" on ${when}`,
      steps: [
        { order: 1, description: `Check calendar conflict for ${when}`, tool: 'calendar.check_conflict', args: { start_iso: extraction.deadline, end_iso: extraction.deadline }, expected_result: 'Conflict status known (free or busy)' },
        { order: 2, description: `Create calendar event "${title}"${extraction.duration_minutes ? ` (${extraction.duration_minutes} min)` : ''}`, tool: 'calendar.create_event', args: { title, start_iso: extraction.deadline, attendees: [] }, expected_result: 'Event exists only if the slot was free; skipped if conflicted' },
        { order: 3, description: 'Draft a confirmation reply to the sender', tool: 'gmail.create_draft', args: { to: extraction.sender, subject: `Re: ${title}` }, expected_result: 'A draft confirmation exists; nothing is sent' },
      ],
      required_tools: ['calendar.check_conflict', 'calendar.create_event', 'gmail.create_draft'],
      policy_requirements: [...BASE_POLICY, 'Skip event creation if a conflict is found.'],
      expected_results: ['Calendar event created or correctly skipped on conflict', 'Draft confirmation ready for approval'],
      verification_requirements: ['Event id/link re-checked against the calendar', 'Draft id re-checked against Gmail drafts', 'No gmail.send was invoked'],
      requires_approval: true,
    };
    return StructuredPlanSchema.parse(plan);
  }

  if (intent === 'deadline') {
    const plan: StructuredPlan = {
      task_id: taskId,
      objective: `Track deadline "${title}" due ${extraction.deadline || extraction.date || 'unknown'}`,
      steps: [
        { order: 1, description: `Create a calendar reminder for the deadline ${extraction.deadline || extraction.date}`, tool: 'calendar.create_event', args: { title: `Deadline: ${title}`, start_iso: extraction.deadline }, expected_result: 'Reminder event exists for the deadline' },
        { order: 2, description: 'Draft a summary of the required actions for the owner', tool: 'gmail.create_draft', args: { to: extraction.sender, subject: `Re: ${title}` }, expected_result: 'A draft summary exists; nothing is sent' },
      ],
      required_tools: ['calendar.create_event', 'gmail.create_draft'],
      policy_requirements: BASE_POLICY,
      expected_results: ['Deadline reminder exists', 'Draft summary ready for approval'],
      verification_requirements: ['Reminder event re-checked against the calendar', 'Required actions match the email only'],
      requires_approval: true,
    };
    return StructuredPlanSchema.parse(plan);
  }

  // follow_up / action_required / informational
  const plan: StructuredPlan = {
    task_id: taskId,
    objective: `Handle "${title}" (${intent})`,
    steps: [
      { order: 1, description: `Draft a reply addressing: ${extraction.required_actions.join('; ') || extraction.description.slice(0, 200)}`, tool: 'gmail.create_draft', args: { to: extraction.sender, subject: `Re: ${title}` }, expected_result: 'A draft reply exists; nothing is sent' },
    ],
    required_tools: ['gmail.create_draft'],
    policy_requirements: BASE_POLICY,
    expected_results: ['Draft reply ready for approval'],
    verification_requirements: ['Draft content matches only facts stated in the email'],
    requires_approval: true,
  };
  return StructuredPlanSchema.parse(plan);
}
