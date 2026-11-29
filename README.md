# BFA HUB — Bintang Futsal Academy Management System

Sistem Informasi Manajemen Akademi Futsal BFA (Absensi, E-Rapport, Buku Kas & Keuangan, serta Portal Pembayaran SPP Orang Tua).

## Arsitektur & Isolasi Keamanan

- **Registration Lock (Fail-Closed)**: Pendaftaran siswa baru dikunci secara default (`BFA_ENABLE_STUDENT_REGISTRATION="false"`, `VITE_ENABLE_STUDENT_REGISTRATION="false"`) dan mengembalikan **HTTP 503 (`REGISTRATION_DISABLED`)** hingga diverifikasi secara eksplisit.
- **Production Client Lock (Fail-Closed)**: Client browser menolak koneksi langsung ke project Production (`bfa-hub-production-2026`) dan `VITE_FIREBASE_ENV=production` secara fail-closed tanpa silent fallback ke Legacy. Konfigurasi Firebase Web SDK tidak diimpor statis di paket publik (`firebase-applet-config.example.json` hanya template nonaktif; konfigurasi aktif wajib disuntikkan melalui environment variables `VITE_FIREBASE_*`).
- **Keyless Backend Authentication (Vercel OIDC + Google Cloud WIF)**: Backend serverless mendukung otentikasi tanpa kunci privat statis melalui Vercel OIDC -> Google STS -> IAM Credentials impersonation & `signBlob`.
- **Target Isolation**:
  - Production Project: `bfa-hub-production-2026` / Database ID: `ai-studio-bfahubbintangfut-e02d4f35-ecd3-486e-9ee5-9fa5b9a78283`
  - Legacy Project: `future-wonder-jwh4c` / Database ID: `ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283`
  - Local Emulator Project: `demo-bfa-hub` / Database ID: `(default)`

## Prasyarat

- Node.js 20+
- npm / bun
- (Opsional untuk pengujian emulator) Java Runtime + Firebase CLI

## Setup Lokal (Mode Emulator — Direkomendasikan)

1. Instal dependensi:
   ```bash
   npm install
   ```

2. Salin template environment lokal (jangan pernah commit file `.env` aktif):
   ```bash
   cp .env.emulator.example .env.local
   ```

3. Jalankan Firebase Emulators (Auth: `9099`, Firestore: `8085`):
   ```bash
   npm run emulators:start
   ```

4. Jalankan aplikasi dalam mode emulator:
   ```bash
   npm run dev:emulator
   ```

## Validasi & Build

```bash
# TypeScript typecheck
npm run lint

# Production build (Vite client + esbuild server bundle)
npm run build

# Automated unit & security guard test suite
npm test
```

## Konfigurasi Environment Deployment (Vercel)

Gunakan `.env.example` sebagai referensi seluruh variabel environment yang dibutuhkan:

- **Rate Limiter (Wajib pada Vercel Preview/Production)**: Setel `BFA_RATE_LIMIT_BACKEND="redis"`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, dan `BFA_RATE_LIMIT_HMAC_SECRET` (>= 32 bytes) melalui Vercel Environment Variables / Secret Store.
- **Keyless WIF Production**: Aktifkan hanya pada `VERCEL_ENV="production"` setelah seluruh konfigurasi IAM/WIF dan `BFA_ALLOW_PRODUCTION_TARGET="true"` terverifikasi.
- **Keamanan Repositori Publik**: Jangan pernah menambahkan file `.env`, service account JSON, kunci privat PEM, atau arsip backup ke repositori.

- **Kontak WhatsApp & Pembayaran Operasional Akademi**: Konfigurasikan `VITE_ACADEMY_WA_PHONE`, `VITE_ACADEMY_WA_DISPLAY`, `VITE_ACADEMY_BANK_ACCOUNT_NO`, `VITE_ACADEMY_BANK_ACCOUNT_HOLDER`, dan `VITE_ACADEMY_QRIS_*` melalui environment variable deployment agar data operasional akademi tidak tersimpan hardcoded di repositori publik.
