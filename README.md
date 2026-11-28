# Inbox Sentinel — Cloudflare-only

Email agent yang membaca inbox, mengekstrak permintaan meeting, mengecek konflik kalender, membuat event, dan membuat **draft** balasan — tanpa pernah mengirim email otomatis.

## Architecture override (dipatuhi)

- **Workers** untuk backend + API, **Workers Static Assets** untuk dashboard (`public/`).
- **D1** untuk state persisten (`migrations/0001_init.sql`): tasks, audit_log, approvals, settings (kill switch).
- **Secrets** untuk Gemini + Google OAuth (`wrangler secret put`, tidak pernah di-commit).
- **Cloudflare Access** untuk proteksi dashboard (diatur di dashboard Cloudflare, bukan di kode).
- **Gemini API** untuk reasoning (`src/lib/gemini.ts`, model default `gemini-3.5-flash-lite`, bisa diubah via secret/env `GEMINI_MODEL`).
- **Tidak ada**: VPS, Docker, server Debian, Python runtime di produksi, SQLite lokal, LLM lokal, proses background always-on, dependensi ASUS VivoPC.

## Komponen (12, sesuai spek)

1. Email ingestion API — `POST /api/ingest` (idempotency key, email dianggap input tidak tepercaya)
2. Structured AI extraction — `POST /api/tasks/:id/extract` (Gemini, respons divalidasi skema, retry maks 2, timeout 10 dtk)
3. Autonomous planner — `POST /api/tasks/:id/plan` (deterministik, allowlist saja)
4. Safety & policy engine — `src/lib/safety.ts` (allowlist, deteksi injection, validasi extraction/plan)
5. Controlled tool executor — `POST /api/tasks/:id/execute` (hanya 3 tool; `gmail.send` sengaja tidak ada)
6. Calendar conflict checker — `calendar.check_conflict` (FreeBusy API bila token ada, dry-run bila belum)
7. Calendar event creation — `calendar.create_event` (diblokir bila konflik)
8. Email draft creation — `gmail.create_draft` (draft saja, tidak pernah kirim di MVP)
9. Independent action verifier — `POST /api/tasks/:id/verify` (dry-run dilaporkan "belum terverifikasi", bukan "selesai")
10. Persistent task state — D1, status: received → extracted → planned → awaiting_approval → executed → verified | blocked | failed
11. Audit logging — `GET /api/audit` (semua aksi tercatat)
12. Dashboard monitoring — `/` (Static Assets: tasks, audit, kill switch, alur tes end-to-end)

Aturan eksekusi: kill switch di D1 (`POST /api/admin/kill-switch`), idempotency key di ingest + eksekusi idempotent per task, approval wajib untuk aksi sensitif, bounded retry, verifikasi setiap side effect.

## Free-tier

- Query D1 berindeks, `LIMIT 50/100`, tanpa read/write yang tidak perlu.
- Tidak ada binding layanan yang tidak dipakai. Workflows/Queues **tidak** dipakai di MVP — `waitUntil` tidak diperlukan karena tiap langkah sinkron dan pendek; keduanya dicatat sebagai opsi bila nanti ada eksekusi multi-langkah yang tahan lama (Workflows) atau pemrosesan async (Queues).
- Gemini: `maxOutputTokens 512`, temperature 0, timeout 10 dtk, fallback deterministik bila kunci/quota habis — ditandai `source: fallback`, bukan diklaim sebagai hasil Gemini.
- Bila quota habis: endpoint mengembalikan fallback / dry-run dengan jelas, bukan error yang menyesatkan.

## Deploy (per fase, tes tiap fase)

```bash
cd inbox-sentinel
npm install
npm test                    # Fase 1-6: unit test logika safety/planner/verifier
npx wrangler dev            # Fase 1: Worker + dashboard lokal (D1 lokal)
npx wrangler d1 create inbox-sentinel-db
# -> salin database_id ke wrangler.toml
npx wrangler d1 migrations apply inbox-sentinel-db --remote   # Fase 2
npx wrangler secret put GEMINI_API_KEY                          # Fase 3
npx wrangler deploy                                             # Fase 7
# Fase 8 (Gmail/Calendar): buat OAuth client di Google Cloud Console,
#   set redirect URI ke https://<worker-domain>/api/oauth/google/callback,
#   lalu: wrangler secret put GOOGLE_CLIENT_ID
#         wrangler secret put GOOGLE_CLIENT_SECRET
#   buka /api/oauth/google/start, izinkan scope gmail.compose + calendar.events.
#   Refresh token tersimpan di D1 (enkripsi at-rest Cloudflare), tidak pernah
#   dikembalikan ke client. Password Google tidak pernah diminta/disimpan.
```

## Demo (setelah deploy)

Buka dashboard → Ingest email tes → Extract → Plan → Approve → Execute → Verify. Tanpa Google terhubung, Execute berjalan dry-run dan Verify jujur melaporkan "belum terverifikasi".

## Fase 2 — Agent Core (LIVE 28 Nov 2026)

- **Modul**: `src/lib/agent/` — skema Zod, classifier (7 kategori), extractor (tanggal relatif dari timestamp email + `TIMEZONE=Asia/Makassar`), context manager (terbatas, maks 2000 karakter), planner terstruktur (deterministik, tervalidasi Zod), state machine, lapisan repository D1, adaptor Gemini v2 (JSON saja, 2 retry, timeout 10 dtk, cap 8192 karakter).
- **State machine**: RECEIVED → CLASSIFYING → EXTRACTING → PLANNING → READY, plus NEEDS_CLARIFICATION (input ambigu) dan FAILED. Setiap transisi tersimpan di `task_transitions` (migrasi `0002_agent_core.sql`) dan diaudit. Task lama Fase 1 (extracted/planned, belum ada transisi) direset ke RECEIVED saat agent run pertama.
- **Endpoint**: `POST /api/tasks/:id/agent-run` (classify → extract → plan; idempotent, `force:true` untuk ulangi), `GET /api/tasks/:id/transitions`. Agent run **tanpa side effect** — tidak pernah memanggil kalender/Gmail; planner hanya menghasilkan rencana.
- **Tes**: 19/19 lolos (`npm test`) — 12 kasus penerimaan Fase 2 (meeting normal, deadline, tanggal relatif, tanggal ambigu, durasi hilang, prompt injection, JSON Gemini invalid, email duplikat, timeout Gemini, email kosong, email oversize, persistensi D1) + 7 tes Fase 1. E2E live terverifikasi di workers.dev.
- **Batasan**: secret Gemini belum disetel — ekstraksi live berjalan mode fallback deterministik (tanggal tetap ter-resolve; klasifikasi/ekstraksi Gemini aktif begitu kunci disetel).

## Yang belum / butuh keputusan user

- **Gemini API key**: belum disetel sebagai secret (pakai `wrangler secret put GEMINI_API_KEY` atau set via API). Sampai disetel, ekstraksi live mode fallback.
- **Google OAuth client**: belum dibuat; butuh client ID/secret + redirect URI domain Worker.
- **Cloudflare Access**: aktifkan di dashboard untuk proteksi dashboard produksi.
