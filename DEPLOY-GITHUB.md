# Deploy via GitHub → Cloudflare dashboard (tanpa terminal)

Repo ini disiapkan untuk Cloudflare Workers Git Integration.

## 1. Buat D1 dulu (dashboard)

1. Buka https://dash.cloudflare.com → Storage & Databases → D1 → Create database
2. Nama: `inbox-sentinel-db`
3. Buka database itu → Console → tempel isi `migrations/0001_init.sql` → jalankan
4. Salin **Database ID** yang muncul

## 2. Isi Database ID ke repo

Di `wrangler.toml`, ganti baris ini:

```toml
database_id = "REPLACE_WITH_D1_ID_AFTER_CREATE"
```

dengan ID dari langkah 1, lalu commit + push. (Bila ID belum diisi, deploy pertama via Git akan gagal validasi D1.)

## 3. Sambungkan Git di dashboard Cloudflare

1. Workers & Pages → Create → **Connect to Git** → pilih repo `inbox-sentinel`
2. Framework preset: biarkan / pilih Worker. Build command: `npm install && npm run build`
   Deploy command: `npx wrangler deploy`
   (Bila dashboard tidak meminta deploy command, biarkan default — `wrangler.toml` sudah mengatur entry `src/index.ts` + Static Assets `public/`.)
3. Deploy. Cloudflare akan deploy ulang otomatis tiap push ke `main`.

## 4. Secret + binding (dashboard)

Di Worker yang sudah ter-deploy → Settings → Variables → Add secret:

- `GEMINI_API_KEY` — kunci Gemini
- `GOOGLE_CLIENT_ID` dan `GOOGLE_CLIENT_SECRET` — bila sudah buat OAuth client Google

Binding D1: Settings → Bindings → D1 Database → variable `DB` → pilih `inbox-sentinel-db`.
Bila binding sudah benar di `wrangler.toml`, langkah ini hanya verifikasi.

## 5. Cloudflare Access (opsional, produksi)

Workers & Pages → pilih Worker → Settings → Cloudflare Access → aktifkan
untuk proteksi dashboard `/`.

## 6. Tes

Buka URL Worker → dashboard → Ingest → Extract → Plan → Approve → Execute → Verify.
Tanpa Google terhubung, Execute berjalan dry-run dan Verify jujur melaporkan
"belum terverifikasi".
