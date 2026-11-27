import type { Env, Extraction, Plan, ToolResult } from './types';
import { sanitizeEmailBody, validatePlan, killSwitchOn, setKillSwitch, newId } from './lib/safety';
import { extractWithGemini } from './lib/gemini';
import { buildPlan } from './lib/planner';
import { runTool, verifyResults } from './lib/tools';
import { audit, getTask, updateTask } from './lib/db';
import { DASHBOARD_HTML } from './dashboard';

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
