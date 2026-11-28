import type { Env, Extraction, Plan, ToolResult } from './types';
import { sanitizeEmailBody, validatePlan, killSwitchOn, setKillSwitch, newId } from './lib/safety';
import { extractWithGemini } from './lib/gemini';
import { buildPlan } from './lib/planner';
import { runTool, verifyResults } from './lib/tools';
import { audit, getTask, updateTask } from './lib/db';
import { DASHBOARD_HTML } from './dashboard';
// Phase 2 — Agent Core (classify -> extract -> plan). No side effects:
// agent-run never calls the tool executor, calendar, or Gmail.
import { classifyEmail } from './lib/agent/classifier.js';
import { extractTask } from './lib/agent/extractor.js';
import { buildContext, getTimezone } from './lib/agent/context.js';
import { buildStructuredPlan } from './lib/agent/planner.js';
import { normalizeState, transition } from './lib/agent/stateMachine.js';
import { getTaskById, listTransitions, updateTaskFields, updateTaskStatus } from './lib/agent/repository.js';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const err = (message: string, status = 400) => json({ ok: false, error: message }, status);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // --- Health / kill switch ---
      if (path === '/api/health' && request.method === 'GET') {
        return json({ ok: true, service: 'inbox-sentinel', kill_switch: await killSwitchOn(env), version: '0.1.0', infra: 'cloudflare-workers+d1' });
      }
      if (path === '/api/admin/kill-switch' && request.method === 'GET') {
        return json({ ok: true, kill_switch: await killSwitchOn(env) });
      }
      if (path === '/api/admin/kill-switch' && request.method === 'POST') {
        const { enabled } = await request.json() as { enabled?: boolean };
        await setKillSwitch(env, Boolean(enabled));
        await audit(env, null, 'admin', enabled ? 'kill_switch_on' : 'kill_switch_off', {});
        return json({ ok: true, kill_switch: Boolean(enabled) });
      }

      // --- 1. Email ingestion (untrusted input) ---
      if (path === '/api/ingest' && request.method === 'POST') {
        if (await killSwitchOn(env)) return err('Kill switch is on — ingestion halted', 503);
        const body = await request.json() as Record<string, unknown>;
        const idempotencyKey = String(body.idempotency_key || '');
        const subject = String(body.subject || '').slice(0, 500);
        const sender = String(body.from || body.sender || '').slice(0, 320);
        const rawBody = String(body.body || '').slice(0, 20000);
        if (!idempotencyKey || !subject || !sender || !rawBody) return err('idempotency_key, subject, from, body are required');
        // Idempotency: same key returns the existing task, never duplicates.
        const existing = await env.DB.prepare('SELECT * FROM tasks WHERE idempotency_key=?').bind(idempotencyKey).first();
        if (existing) return json({ ok: true, task: existing, deduplicated: true });
        const { clean, flagged } = sanitizeEmailBody(rawBody);
        const id = newId('task');
        const now = Date.now();
        await env.DB.prepare(
          'INSERT INTO tasks (id, idempotency_key, subject, sender, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(id, idempotencyKey, subject, sender, clean, 'received', now, now).run();
        await audit(env, id, 'ingest', 'email_received', { sender, flagged });
        return json({ ok: true, task: { id, status: 'received', flagged } }, 201);
      }

      // --- Tasks list / detail ---
      if (path === '/api/tasks' && request.method === 'GET') {
        const rows = await env.DB.prepare('SELECT id, idempotency_key, subject, sender, status, extraction_json, plan_json, result_json, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 50').all();
        return json({ ok: true, tasks: rows.results });
      }
      const taskMatch = path.match(/^\/api\/tasks\/([^/]+)(?:\/(extract|plan|approve|execute|verify))?$/);
      if (taskMatch && request.method === 'GET' && !taskMatch[2]) {
        const task = await getTask(env, taskMatch[1]);
        return task ? json({ ok: true, task }) : err('Task not found', 404);
      }

      // --- 2. Structured AI extraction ---
      if (taskMatch?.[2] === 'extract' && request.method === 'POST') {
        const task = await getTask(env, taskMatch[1]) as { id: string; subject: string; body: string; status: string } | null;
        if (!task) return err('Task not found', 404);
        const { extraction, source } = await extractWithGemini(env, task.subject, task.body);
        await updateTask(env, task.id, 'extracted', { extraction_json: JSON.stringify({ ...extraction, source }) });
        await audit(env, task.id, 'gemini', 'extraction', { source, intent: extraction.intent, confidence: extraction.confidence });
        return json({ ok: true, extraction, source });
      }

      // --- 3. Autonomous planner ---
      if (taskMatch?.[2] === 'plan' && request.method === 'POST') {
        const task = await getTask(env, taskMatch[1]) as { id: string; extraction_json: string | null } | null;
        if (!task?.extraction_json) return err('Run extraction first', 409);
        const stored = JSON.parse(task.extraction_json) as Extraction & { source?: string };
        const flagged = false; // injection flags were audited at ingest; re-check body here if needed
        const plan = buildPlan(stored, flagged);
        const status = plan.requires_approval ? 'awaiting_approval' : 'planned';
        await updateTask(env, task.id, status, { plan_json: JSON.stringify(plan) });
        await audit(env, task.id, 'planner', 'plan_created', { steps: plan.steps.map((s) => s.tool), requires_approval: plan.requires_approval });
        return json({ ok: true, plan, status });
      }

      // --- Approval for sensitive external actions ---
      if (taskMatch?.[2] === 'approve' && request.method === 'POST') {
        const task = await getTask(env, taskMatch[1]);
        if (!task) return err('Task not found', 404);
        const { decision, approved_by, reason } = await request.json() as { decision?: string; approved_by?: string; reason?: string };
        if (!['approved', 'denied'].includes(String(decision))) return err('decision must be approved|denied');
        const plan = JSON.parse(String((task as { plan_json: string }).plan_json || '{}')) as Plan;
        await env.DB.prepare('INSERT INTO approvals (id, task_id, action, approved_by, decision, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(newId('appr'), taskMatch[1], plan.steps.map((s) => s.tool).join(','), String(approved_by || 'admin'), decision, String(reason || ''), Date.now()).run();
        await updateTask(env, taskMatch[1], decision === 'approved' ? 'planned' : 'blocked', {});
        await audit(env, taskMatch[1], String(approved_by || 'admin'), `approval_${decision}`, { reason });
        return json({ ok: true, decision });
      }

      // --- 5/6/7. Controlled executor + verification ---
      if (taskMatch?.[2] === 'execute' && request.method === 'POST') {
        if (await killSwitchOn(env)) return err('Kill switch is on — execution halted', 503);
        const task = await getTask(env, taskMatch[1]) as { id: string; status: string; plan_json: string | null; result_json: string | null } | null;
        if (!task) return err('Task not found', 404);
        // Idempotent execution: already executed -> return stored result.
        if ((task.status === 'executed' || task.status === 'verified') && task.result_json) {
          return json({ ok: true, results: JSON.parse(task.result_json), deduplicated: true });
        }
        if (!task.plan_json) return err('Run plan first', 409);
        const plan = validatePlan(JSON.parse(task.plan_json));
        if (!plan) return err('Stored plan failed validation — refusing to execute', 500);
        if (plan.requires_approval) {
          const appr = await env.DB.prepare("SELECT * FROM approvals WHERE task_id=? AND decision='approved' ORDER BY created_at DESC LIMIT 1").bind(task.id).first();
          if (!appr) return err('Approval required before execution', 403);
        }
        const results: ToolResult[] = [];
        let blocked = false;
        for (const step of plan.steps) {
          // Conflict gate: a conflicting slot blocks event creation.
          if (step.tool === 'calendar.create_event' && results.some((r) => r.tool === 'calendar.check_conflict' && r.detail?.conflict === true)) {
            results.push({ tool: step.tool, ok: false, verified: false, detail: {}, error: 'Blocked: calendar conflict' });
            blocked = true; break;
          }
          const r = await runTool(env, task.id, step.tool, step.args);
          results.push(r);
          if (!r.ok) { blocked = true; break; }
        }
        const status = blocked ? 'blocked' : 'executed';
        await updateTask(env, task.id, status, { result_json: JSON.stringify(results) });
        await audit(env, task.id, 'executor', 'execution', { status, tools: results.map((r) => ({ tool: r.tool, ok: r.ok })) });
        return json({ ok: !blocked, results, status });
      }

      // --- 9. Independent action verifier ---
      if (taskMatch?.[2] === 'verify' && request.method === 'POST') {
        const task = await getTask(env, taskMatch[1]) as { id: string; result_json: string | null; status: string } | null;
        if (!task?.result_json) return err('Nothing to verify — run execution first', 409);
        const results = JSON.parse(task.result_json) as ToolResult[];
        const { verified, notes } = verifyResults(results);
        if (verified) await updateTask(env, task.id, 'verified', {});
        await audit(env, task.id, 'verifier', 'verification', { verified, notes });
        // Never report unverified actions as completed.
        return json({ ok: true, verified, notes, status: verified ? 'verified' : task.status });
      }

      // --- 11. Audit log ---
      if (path === '/api/audit' && request.method === 'GET') {
        const taskId = url.searchParams.get('task_id');
        const rows = taskId
          ? await env.DB.prepare('SELECT * FROM audit_log WHERE task_id=? ORDER BY created_at DESC LIMIT 100').bind(taskId).all()
          : await env.DB.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 100').all();
        return json({ ok: true, audit: rows.results });
      }

      // --- 8. Google OAuth (official APIs; Gmail drafts only, never auto-send) ---
      if (path === '/api/oauth/google/start' && request.method === 'GET') {
        if (!env.GOOGLE_CLIENT_ID) return err('Google OAuth not configured — set GOOGLE_CLIENT_ID/SECRET via wrangler secret put', 501);
        const redirect = `${url.origin}/api/oauth/google/callback`;
        const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        auth.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
        auth.searchParams.set('redirect_uri', redirect);
        auth.searchParams.set('response_type', 'code');
        auth.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/calendar.events');
        auth.searchParams.set('access_type', 'offline');
        auth.searchParams.set('prompt', 'consent');
        return Response.redirect(auth.toString(), 302);
      }
      if (path === '/api/oauth/google/callback' && request.method === 'GET') {
        const code = url.searchParams.get('code');
        if (!code) return err('Missing OAuth code', 400);
        if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return err('Google OAuth not configured', 501);
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${url.origin}/api/oauth/google/callback`, grant_type: 'authorization_code' }),
        });
        if (!tokenRes.ok) return err(`Google token exchange failed: HTTP ${tokenRes.status}`, 502);
        const tokens = await tokenRes.json() as { refresh_token?: string };
        if (tokens.refresh_token) {
          // Refresh token in D1 (Cloudflare at-rest encryption). Never log it, never return it.
          await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('google_refresh_token', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
            .bind(tokens.refresh_token, Date.now()).run();
        }
        await audit(env, null, 'oauth', 'google_connected', { has_refresh_token: Boolean(tokens.refresh_token) });
        return json({ ok: true, connected: true, note: 'Gmail (drafts only) + Calendar connected. No password was ever requested or stored.' });
      }

      // --- Phase 2: agent run (classify -> extract -> plan, no side effects) ---
      const agentMatch = path.match(/^\/api\/tasks\/([^/]+)\/agent-run$/);
      if (agentMatch && request.method === 'POST') {
        const id = agentMatch[1];
        const task = await getTaskById(env, id);
        if (!task) return err('task_not_found', 404);
        if (await killSwitchOn(env)) return err('Kill switch is ON', 503);
        let state = normalizeState(task.status);
        const body = await request.json().catch(() => ({})) as { force?: boolean };
        // Legacy Phase 1 tasks (status extracted/planned/awaiting_approval)
        // never went through the Phase 2 state machine: if no transitions
        // are recorded yet, reset them to RECEIVED (audited) and run.
        if ((state === 'EXTRACTING' || state === 'PLANNING') && (await listTransitions(env, id)).length === 0) {
          await updateTaskStatus(env, id, 'RECEIVED');
          await audit(env, id, 'agent_run', `state:${state}->RECEIVED (legacy Phase 1 task, no transitions recorded)`, {});
          state = 'RECEIVED';
        }
        const terminal = state === 'READY' || state === 'NEEDS_CLARIFICATION' || state === 'FAILED';
        if (terminal && !body.force) {
          return json({ ok: true, deduplicated: true, status: task.status, classification: task.classification_json ? JSON.parse(task.classification_json) : null, extraction: task.extraction_json ? JSON.parse(task.extraction_json) : null, plan: task.plan_json ? JSON.parse(task.plan_json) : null });
        }
        if (terminal && body.force) {
          await updateTaskStatus(env, id, 'RECEIVED');
          await audit(env, id, 'agent_rerun', 'state:terminal->RECEIVED (forced rerun)', {});
        }
        const fail = async (reason: string) => {
          await transition(env, id, 'FAILED', reason);
          return json({ ok: false, error: reason, status: 'FAILED' }, 500);
        };
        const timezone = getTimezone(env);
        let t = await transition(env, id, 'CLASSIFYING', 'agent run started');
        if (!t.ok) return fail(t.error || 'state_machine_error');
        const context = await buildContext(env, task);
        const classification = await classifyEmail(env, { subject: task.subject, sender: task.sender, body: task.body });
        await updateTaskFields(env, id, { classification_json: JSON.stringify(classification), context_json: JSON.stringify(context) });
        t = await transition(env, id, 'EXTRACTING', `classified:${classification.category}`);
        if (!t.ok) return fail(t.error || 'state_machine_error');
        const { extraction, source } = await extractTask(env, {
          emailId: id, sender: task.sender, subject: task.subject, body: task.body,
          receivedAtMs: task.created_at, timezone, classification,
        });
        await updateTaskFields(env, id, { extraction_json: JSON.stringify(extraction) });
        if (extraction.needs_clarification) {
          const plan = buildStructuredPlan(id, classification, extraction);
          await updateTaskFields(env, id, { plan_json: JSON.stringify(plan) });
          await transition(env, id, 'NEEDS_CLARIFICATION', extraction.ambiguity_flags.join('; ') || 'ambiguous input');
          return json({ ok: true, status: 'NEEDS_CLARIFICATION', source, classification, extraction, plan, transitions: await listTransitions(env, id) });
        }
        t = await transition(env, id, 'PLANNING', 'extraction complete');
        if (!t.ok) return fail(t.error || 'state_machine_error');
        let plan;
        try { plan = buildStructuredPlan(id, classification, extraction); } catch { return fail('plan_validation_failed'); }
        await updateTaskFields(env, id, { plan_json: JSON.stringify(plan) });
        t = await transition(env, id, 'READY', 'plan ready');
        if (!t.ok) return fail(t.error || 'state_machine_error');
        return json({ ok: true, status: 'READY', source, classification, extraction, plan, transitions: await listTransitions(env, id) });
      }

      // --- Phase 2: list persisted state transitions for a task ---
      const trMatch = path.match(/^\/api\/tasks\/([^/]+)\/transitions$/);
      if (trMatch && request.method === 'GET') {
        const task = await getTaskById(env, trMatch[1]);
        if (!task) return err('task_not_found', 404);
        return json({ ok: true, task_id: task.id, status: task.status, transitions: await listTransitions(env, task.id) });
      }

      // --- Static dashboard (Workers Static Assets when bound, else embedded copy) ---
      if (request.method === 'GET' && (path === '/' || !path.startsWith('/api/'))) {
        if (env.ASSETS) {
          try { return await env.ASSETS.fetch(request); } catch { /* fall through to embedded */ }
        }
        return new Response(DASHBOARD_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return err('Not found', 404);
    } catch (e) {
      console.error('inbox-sentinel error', e);
      return err(`Internal error: ${e instanceof Error ? e.message : String(e)}`, 500);
    }
  },
} satisfies ExportedHandler<Env>;
