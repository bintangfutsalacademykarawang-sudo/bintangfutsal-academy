/**
 * BFA HUB — DATABASE TARGET & HEALTH ENDPOINT VERIFICATION TEST
 * Mode: UNIT / INTEGRATION TEST FOR LEGACY DATABASE ID & HEALTH ROUTE
 */

import { 
  LEGACY_PROJECT_ID, 
  LOCKED_PRODUCTION_PROJECT_ID, 
  LEGACY_DATABASE_ID, 
  EMULATOR_PROJECT_ID,
  EMULATOR_DATABASE_ID,
  assertProductionLockGuard,
} from '../src/server/firestoreBackendStore';
import { createBackendRouter } from '../src/server/backendRouter';
import { InMemoryBackendStore } from '../src/server/trustedBackendService';

async function runDatabaseTargetHealthTests() {
  let passed = 0;
  let failed = 0;

  function testAssert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${testName}${detail ? ` -> ${detail}` : ''}`);
      failed++;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — SUITE AUDIT DATABASE TARGET & HEALTH ENDPOINT');
  console.log('======================================================================');

  // 1. Verifikasi Konstanta Database ID & Project Target
  testAssert(LEGACY_PROJECT_ID === 'future-wonder-jwh4c', '1.1 LEGACY_PROJECT_ID bernilai future-wonder-jwh4c');
  testAssert(
    LEGACY_DATABASE_ID === 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283',
    '1.2 LEGACY_DATABASE_ID cocok persis dengan ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283'
  );
  testAssert(LOCKED_PRODUCTION_PROJECT_ID === 'bfa-hub-production-2026', '1.3 LOCKED_PRODUCTION_PROJECT_ID bernilai bfa-hub-production-2026');
  testAssert(EMULATOR_PROJECT_ID === 'demo-bfa-hub' && EMULATOR_DATABASE_ID === '(default)', '1.4 Konfigurasi emulator demo-bfa-hub @ (default) dipertahankan');

  // 2. Production Lock Guard Test
  process.env.GCLOUD_PROJECT = 'bfa-hub-production-2026';

  let guardBlocked = false;
  try {
    assertProductionLockGuard('future-wonder-jwh4c');
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK') && err.message.includes('bfa-hub-production-2026')) {
      guardBlocked = true;
    }
  }
  testAssert(guardBlocked, '2.1 Production Lock guard memblokir project bfa-hub-production-2026 secara mutlak');

  let directProdBlocked = false;
  try {
    assertProductionLockGuard('bfa-hub-production-2026');
  } catch {
    directProdBlocked = true;
  }
  testAssert(directProdBlocked, '2.2 Parameter target bfa-hub-production-2026 ditolak langsung');

  delete process.env.GCLOUD_PROJECT;

  // 3. Health Endpoint Reporting Actual Legacy Target
  class CustomMockStore extends InMemoryBackendStore {
    public override readonly projectId = 'future-wonder-jwh4c';
    public override readonly databaseId = 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283';
  }

  const mockStore = new CustomMockStore();
  const router = createBackendRouter({ store: mockStore, env: 'legacy' });

  let capturedStatus: number = 0;
  let capturedJson: any = null;

  const req: any = { method: 'GET', url: '/health', headers: {} };
  const res: any = {
    status: (code: number) => {
      capturedStatus = code;
      return res;
    },
    json: (data: any) => {
      capturedJson = data;
      return res;
    }
  };

  const healthRoute = (router as any).stack.find((layer: any) => layer.route?.path === '/health');
  if (healthRoute) {
    await healthRoute.route.stack[0].handle(req, res, () => {});
  }

  testAssert(capturedStatus === 200, '3.1 Status HTTP /api/health bernilai 200 saat Firestore terhubung');
  testAssert(capturedJson?.status === 'READY', '3.2 Health status bernilai READY');
  testAssert(capturedJson?.projectId === 'future-wonder-jwh4c', '3.3 Health endpoint mengembalikan projectId future-wonder-jwh4c');
  testAssert(
    capturedJson?.databaseId === 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283',
    '3.4 Health endpoint mengembalikan databaseId ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283'
  );
  testAssert(capturedJson?.firestoreAccessible === true, '3.5 firestoreAccessible bernilai true');

  // 4. Health Endpoint Failing Store Test
  class FailingStore extends InMemoryBackendStore {
    public override async getStudentCounter(): Promise<number> {
      throw new Error('NETWORK_TIMEOUT_SIMULATED');
    }
  }

  const failingStore = new FailingStore();
  const failingRouter = createBackendRouter({ store: failingStore, env: 'legacy' });

  let failingStatus: number = 0;
  let failingJson: any = null;

  const reqFail: any = { method: 'GET', url: '/health', headers: {} };
  const resFail: any = {
    status: (code: number) => {
      failingStatus = code;
      return resFail;
    },
    json: (data: any) => {
      failingJson = data;
      return resFail;
    }
  };

  const failingRoute = (failingRouter as any).stack.find((layer: any) => layer.route?.path === '/health');
  if (failingRoute) {
    await failingRoute.route.stack[0].handle(reqFail, resFail, () => {});
  }

  testAssert(failingStatus === 503, '4.1 Status HTTP /api/health bernilai 503 saat Firestore gagal terhubung');
  testAssert(failingJson?.status === 'DEGRADED', '4.2 Health status bernilai DEGRADED saat koneksi terputus');
  testAssert(failingJson?.firestoreAccessible === false, '4.3 firestoreAccessible bernilai false saat koneksi terputus');

  console.log(`\nHASIL AKHIR DATABASE TARGET TEST: ${passed} Lulus, ${failed} Gagal`);
  if (failed > 0) {
    process.exit(1);
  }
}

runDatabaseTargetHealthTests().catch((err) => {
  console.error('Fatal error in database target health test:', err);
  process.exit(1);
});
