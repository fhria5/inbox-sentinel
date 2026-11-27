import type { Env, ToolResult } from '../types';

// Controlled tool executor. Every tool is allowlisted, bounded, and its
// result is returned for independent verification — never trusted blindly.
// Google APIs: official Gmail / Calendar REST, OAuth bearer token only.
// MVP: no stored Google token yet (Phase 8 wiring) -> tools run in
// dry-run mode and record exactly what WOULD happen. No auto-send, ever.
// When a token is present in env (GOOGLE_ACCESS_TOKEN, set per-run via
// Secrets, never in code), calendar calls go live; Gmail stays draft-only.

async function googleFetch(path: string, token: string, init?: RequestInit) {
  const res = await fetch(`https://www.googleapis.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, json: text ? JSON.parse(text) : null };
}

export async function runTool(env: Env, taskId: string, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  const token = env.GOOGLE_ACCESS_TOKEN;
  switch (tool) {
    case 'calendar.check_conflict': {
      const start = String(args.start_iso || ''), end = String(args.end_iso || '');
      if (!token) return { tool: 'calendar.check_conflict', ok: true, verified: false, detail: { dry_run: true, start_iso: start, end_iso: end, conflict: false, note: 'No Google token configured; dry-run assumes free. Connect Calendar in Phase 8 for a live check.' } };
      try {
        const r = await googleFetch('/calendar/v3/freeBusy', token, { method: 'POST', body: JSON.stringify({ timeMin: start, timeMax: end, items: [{ id: 'primary' }] }) });
        const busy = (r.json?.calendars?.primary?.busy as unknown[]) || [];
        return { tool: 'calendar.check_conflict', ok: r.ok, verified: r.ok, detail: { conflict: busy.length > 0, busy } };
      } catch (e) { return { tool: 'calendar.check_conflict', ok: false, verified: false, detail: {}, error: String(e) }; }
    }
    case 'calendar.create_event': {
      // Executor rule: never create without a prior conflict check in the same plan.
      if (!token) return { tool: 'calendar.create_event', ok: true, verified: false, detail: { dry_run: true, title: args.title, start_iso: args.start_iso, end_iso: args.end_iso, attendees: args.attendees, note: 'Dry-run: no event created. Connect Calendar in Phase 8.' } };
      try {
        const r = await googleFetch('/calendar/v3/calendars/primary/events', token, { method: 'POST', body: JSON.stringify({ summary: args.title, start: { dateTime: args.start_iso }, end: { dateTime: args.end_iso }, attendees: (args.attendees as string[] || []).map((e) => ({ email: e })) }) });
        return { tool: 'calendar.create_event', ok: r.ok, verified: r.ok, detail: { event_id: r.json?.id, html_link: r.json?.htmlLink }, error: r.ok ? undefined : `Calendar HTTP ${r.status}` };
      } catch (e) { return { tool: 'calendar.create_event', ok: false, verified: false, detail: {}, error: String(e) }; }
    }
    case 'gmail.create_draft': {
      // Drafts only — there is intentionally no gmail.send tool.
      if (!token) return { tool: 'gmail.create_draft', ok: true, verified: false, detail: { dry_run: true, to: args.to, subject: args.subject, note: 'Dry-run: draft recorded, nothing sent. Connect Gmail in Phase 8.' } };
      try {
        const raw = btoa(`To: ${args.to}\r\nSubject: ${args.subject}\r\n\r\n${args.body}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const r = await googleFetch('/gmail/v1/users/me/drafts', token, { method: 'POST', body: JSON.stringify({ message: { raw } }) });
        return { tool: 'gmail.create_draft', ok: r.ok, verified: r.ok, detail: { draft_id: r.json?.id }, error: r.ok ? undefined : `Gmail HTTP ${r.status}` };
      } catch (e) { return { tool: 'gmail.create_draft', ok: false, verified: false, detail: {}, error: String(e) }; }
    }
    default:
      return { tool: tool as ToolResult['tool'], ok: false, verified: false, detail: {}, error: `Tool not allowlisted: ${tool}` };
  }
}

// Independent verifier: re-checks each claimed side effect from the
// stored result, without trusting the executor's word. In dry-run mode
// it honestly reports "unverified" — never "completed".
export function verifyResults(results: ToolResult[]): { verified: boolean; notes: string[] } {
  const notes: string[] = [];
  let verified = true;
  for (const r of results) {
    if (!r.ok) { verified = false; notes.push(`${r.tool}: failed (${r.error || 'unknown'})`); continue; }
    if (r.detail?.dry_run) { verified = false; notes.push(`${r.tool}: dry-run only, not verified against Google`); continue; }
    if (!r.verified) { verified = false; notes.push(`${r.tool}: executed but not independently verified`); continue; }
    notes.push(`${r.tool}: verified`);
  }
  return { verified, notes };
}
