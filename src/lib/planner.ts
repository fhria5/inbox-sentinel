import type { Extraction, Plan } from '../types';

// Autonomous planner — deterministic, allowlisted only. It never invents
// a tool, never sends email, and flags anything sensitive for approval.
export function buildPlan(ex: Extraction, flaggedInjection: boolean): Plan {
  if (flaggedInjection) {
    return { steps: [], requires_approval: true, approval_reason: 'Email contained injection-like patterns; manual review required.' };
  }
  if (ex.intent === 'info_only' || ex.intent === 'other') {
    return { steps: [], requires_approval: false, approval_reason: null };
  }
  if (ex.intent === 'meeting_request') {
    if (!ex.start_iso || !ex.end_iso) {
      // No usable time: draft a clarification reply, do not guess a slot.
      return {
        steps: [{ tool: 'gmail.create_draft', args: { to: ex.attendees[0] || '', subject: `Re: ${ex.proposed_title}`, body: `Hi,\n\nThanks for reaching out about "${ex.proposed_title}". Could you confirm a date and time that works for you?\n\n— Inbox Sentinel (draft, not sent)` }, reason: 'No date/time in email; ask for clarification via draft only' }],
        requires_approval: true,
        approval_reason: 'Draft reply needs human approval before any external action.',
      };
    }
    return {
      steps: [
        { tool: 'calendar.check_conflict', args: { start_iso: ex.start_iso, end_iso: ex.end_iso }, reason: 'Check the proposed slot first' },
        { tool: 'calendar.create_event', args: { title: ex.proposed_title, start_iso: ex.start_iso, end_iso: ex.end_iso, attendees: ex.attendees }, reason: 'Create event only if no conflict' },
        { tool: 'gmail.create_draft', args: { to: ex.attendees[0] || '', subject: `Re: ${ex.proposed_title}`, body: `Hi,\n\nI've held ${ex.start_iso} for "${ex.proposed_title}". Let me know if that still works.\n\n— Inbox Sentinel (draft, not sent)` }, reason: 'Draft confirmation; never auto-send' },
      ],
      requires_approval: true,
      approval_reason: 'Calendar creation + external draft are sensitive actions.',
    };
  }
  // follow_up
  return {
    steps: [{ tool: 'gmail.create_draft', args: { to: ex.attendees[0] || '', subject: `Re: ${ex.proposed_title}`, body: `Hi,\n\nFollowing up on "${ex.proposed_title}".\n\n— Inbox Sentinel (draft, not sent)` }, reason: 'Draft follow-up only' }],
    requires_approval: true,
    approval_reason: 'External draft needs human approval.',
  };
}
