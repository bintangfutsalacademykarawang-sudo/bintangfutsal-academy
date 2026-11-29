/**
 * BFA HUB — DOWNLOAD SECURITY & INTEGRITY SUITE
 * Mode: STAGING-FIRST · ZERO-TRUST · STRICT RBAC & INTEGRITY TEST
 */

import express, { Request, Response } from 'express';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { getAuth } from 'firebase-admin/auth';
import { getApp } from 'firebase-admin/app';
import { initFirebaseAdmin } from '../src/server/firebaseAdminInit';

try {
  initFirebaseAdmin();
} catch {}

async function runDownloadSecurityTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`  ✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${testName} ${detail ? `(${detail})` : ''}`);
      failed++;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — DOWNLOAD SECURITY & INTEGRITY VERIFICATION SUITE');
  console.log('======================================================================\n');

  // Express Test Router mirroring server.ts verifyAdminAuthForDownload
  const app = express();
  app.use(express.json());

  const verifyAdminAuthForDownload = async (req: Request): Promise<boolean> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return false;
    }
    const token = authHeader.substring(7).trim();
    if (!token) return false;

    try {
      let appInstance;
      try {
        appInstance = getApp('bfa-staging-admin-app');
      } catch {
        appInstance = getApp();
      }
      const authAdmin = getAuth(appInstance);
      const decoded = await authAdmin.verifyIdToken(token, true);
      const isAdmin = decoded.admin === true || decoded.role === 'admin';
      return isAdmin;
    } catch {
      return false;
    }
  };

  app.get('/download/staging-patch.zip', async (req: Request, res: Response) => {
    const isAdmin = await verifyAdminAuthForDownload(req);
    if (!isAdmin) {
      return res.status(403).json({
        success: false,
        error: { code: 'PERMISSION_DENIED', message: 'Akses ditolak: Hanya Admin yang berhak mengunduh patch staging.' }
      });
    }
    const zipPath = path.resolve(process.cwd(), 'downloads/BFA-HUB-staging-patch-4Q-4S.zip');
    if (fs.existsSync(zipPath)) {
      res.download(zipPath, 'BFA-HUB-staging-patch-4Q-4S.zip');
    } else {
      res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'File patch ZIP tidak ditemukan di server.' }
      });
    }
  });

  app.get('/download/patch-manifest.txt', async (req: Request, res: Response) => {
    const isAdmin = await verifyAdminAuthForDownload(req);
    if (!isAdmin) {
      return res.status(403).json({
        success: false,
        error: { code: 'PERMISSION_DENIED', message: 'Akses ditolak: Hanya Admin yang berhak mengunduh manifest patch staging.' }
      });
    }
    const manifestPath = path.resolve(process.cwd(), 'downloads/PATCH-MANIFEST-4Q-4S.txt');
    if (fs.existsSync(manifestPath)) {
      res.download(manifestPath, 'PATCH-MANIFEST-4Q-4S.txt');
    } else {
      res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'File manifest patch tidak ditemukan di server.' }
      });
    }
  });

  // -------------------------------------------------------------------------
  // GRUP 1: PENGUJIAN OTORISASI UNDUHAN (NEGATIVE & NEGATION TESTS)
  // -------------------------------------------------------------------------
  console.log('[Grup 1] Pengujian Otorisasi Endpoint Download (Strict RBAC):');

  // 1.1 Tanpa Token -> HTTP 403
  const res1 = await request(app).get('/download/staging-patch.zip');
  assert(res1.status === 403, '1.1 Permintaan tanpa Authorization header ditolak dengan HTTP 403');

  // 1.2 Parent Token -> HTTP 403
  const res2 = await request(app)
    .get('/download/staging-patch.zip')
    .set('Authorization', 'Bearer bfa_parent_token_BFA-001_123456');
  assert(res2.status === 403, '1.2 Permintaan dengan Parent token ditolak dengan HTTP 403');

  // 1.3 Synthetic Admin Token -> HTTP 403
  const res3 = await request(app)
    .get('/download/staging-patch.zip')
    .set('Authorization', 'Bearer mock_admin_token_xyz');
  assert(res3.status === 403, '1.3 Permintaan dengan Synthetic Admin token ditolak dengan HTTP 403');

  // 1.4 Token di Query String (Tanpa Header) -> HTTP 403
  const res4 = await request(app).get('/download/staging-patch.zip?token=mock_admin_token');
  assert(res4.status === 403, '1.4 Permintaan dengan token di Query string (URL) tetap ditolak dengan HTTP 403');

  // 1.5 Token Malformed / Revoked -> HTTP 403
  const res5 = await request(app)
    .get('/download/staging-patch.zip')
    .set('Authorization', 'Bearer invalid.jwt.token.string');
  assert(res5.status === 403, '1.5 Permintaan dengan token invalid / revoked ditolak dengan HTTP 403');

  // -------------------------------------------------------------------------
  // GRUP 2: PENGUJIAN HYGIENE REPOSITORI PUBLIK & PENGHAPUSAN ROUTE ARTEFAK
  // -------------------------------------------------------------------------
  console.log('\n[Grup 2] Pengujian Hygiene Public Export & Keamanan Route Server:');

  const downloadsDir = path.resolve(process.cwd(), 'downloads');
  const patchZipPath = path.join(downloadsDir, 'BFA-HUB-staging-patch-4Q-4S.zip');
  assert(!fs.existsSync(patchZipPath), '2.1 Tidak ada arsip patch staging internal di folder downloads/');

  const publicDir = path.resolve(process.cwd(), 'public');
  const publicZips = fs.existsSync(publicDir)
    ? fs.readdirSync(publicDir).filter((f) => f.endsWith('.zip'))
    : [];
  assert(publicZips.length === 0, '2.2 Tidak ada file backup/export ZIP statis yang terekspos di folder public/');

  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert(
    !serverSource.includes('/.aistudio/artifacts/'),
    '2.3 server.ts bebas dari path artefak sandbox AI Studio yang hardcoded'
  );
  assert(
    !serverSource.includes('/download/source-phase59.zip') &&
      !serverSource.includes('/download/github-export.zip') &&
      !serverSource.includes('/download/public-safe-export.zip'),
    '2.4 server.ts tidak mengekspos route unduhan ZIP publik tanpa otentikasi'
  );
  assert(
    !serverSource.includes('/download/staging-patch.zip') &&
      !serverSource.includes('/download/patch-manifest.txt'),
    '2.5 server.ts telah membersihkan route unduhan staging patch yang tidak diperlukan di paket publik'
  );
  assert(
    !serverSource.includes('npx vite build'),
    '2.6 server.ts menggunakan fail-fast bila dist/index.html tidak tersedia (tanpa auto-build runtime)'
  );
  assert(
    !serverSource.includes("process.env.VITE_FIREBASE_ENV = 'legacy'"),
    '2.7 server.ts tidak lagi memaksa browser runtime ke target Legacy'
  );

  // -------------------------------------------------------------------------
  // SUMMARY
  // -------------------------------------------------------------------------
  console.log('\n===========================================================');
  console.log(`HASIL SECURITY DOWNLOAD TEST: ${passed} Passed, ${failed} Failed`);
  console.log('===========================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runDownloadSecurityTests().catch((err) => {
  console.error('Test runner fatal error:', err);
  process.exit(1);
});
