import { 
  resolveFirebaseEnvironment, 
  emulatorConfig, 
  LEGACY_FIREBASE_PROJECT_ID,
  LEGACY_FIRESTORE_DATABASE_ID,
  LOCKED_PRODUCTION_PROJECT_ID,
} from '../src/firebase';
import fs from 'node:fs';
import path from 'node:path';

const MOCK_LEGACY_CLIENT_CONFIG = {
  projectId: LEGACY_FIREBASE_PROJECT_ID,
  appId: '1:999999999999:web:syntheticlegacytest01',
  apiKey: 'synthetic-test-web-api-key-not-secret',
  authDomain: 'future-wonder-jwh4c.firebaseapp.com',
  firestoreDatabaseId: LEGACY_FIRESTORE_DATABASE_ID,
  storageBucket: 'future-wonder-jwh4c.firebasestorage.app',
  messagingSenderId: '999999999999',
  measurementId: '',
  oAuthClientId: '',
  recaptchaSiteKey: '',
};

const MOCK_LEGACY_ENV_VARS = {
  VITE_FIREBASE_PROJECT_ID: MOCK_LEGACY_CLIENT_CONFIG.projectId,
  VITE_FIREBASE_DATABASE_ID: MOCK_LEGACY_CLIENT_CONFIG.firestoreDatabaseId,
  VITE_FIREBASE_API_KEY: MOCK_LEGACY_CLIENT_CONFIG.apiKey,
  VITE_FIREBASE_APP_ID: MOCK_LEGACY_CLIENT_CONFIG.appId,
  VITE_FIREBASE_AUTH_DOMAIN: MOCK_LEGACY_CLIENT_CONFIG.authDomain,
  VITE_FIREBASE_STORAGE_BUCKET: MOCK_LEGACY_CLIENT_CONFIG.storageBucket,
  VITE_FIREBASE_MESSAGING_SENDER_ID: MOCK_LEGACY_CLIENT_CONFIG.messagingSenderId,
};

function runEnvGuardTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${testName}${detail ? ` -> ${detail}` : ''}`);
      failed++;
    }
  }

  console.log('======================================================================');
  console.log('BFA HUB — SUITE PENGUJIAN ENVIRONMENT GUARD & LEGACY RECOVERY ISOLATION');
  console.log('======================================================================');

  // --- KELOMPOK 1: MODE EMULATOR LOKAL ---
  console.log('\n[Grup 1] Pengujian Mode Emulator:');

  const res1 = resolveFirebaseEnvironment({
    MODE: 'development',
    DEV: true,
    VITE_USE_EMULATOR: 'true'
  });
  assert(res1.target === 'emulator' && res1.isEmulator === true, '1.1 VITE_USE_EMULATOR=true mengaktifkan target emulator');
  assert(res1.config.projectId === 'demo-bfa-hub', '1.2 Config emulator menggunakan demo project ID');
  assert(res1.emulatorHost === '127.0.0.1' && res1.emulatorFirestorePort === 8085 && res1.emulatorAuthPort === 9099, '1.3 Port default emulator sesuai spesifikasi (Firestore 8085, Auth 9099)');

  const res2 = resolveFirebaseEnvironment({
    MODE: 'emulator',
    DEV: true
  });
  assert(res2.target === 'emulator' && res2.isEmulator === true, '1.4 MODE=emulator mengaktifkan target emulator secara otomatis');

  const res3 = resolveFirebaseEnvironment({
    MODE: 'development',
    DEV: true,
    VITE_FIREBASE_ENV: 'emulator'
  });
  assert(res3.target === 'emulator', '1.5 VITE_FIREBASE_ENV=emulator mengaktifkan target emulator');

  const res4 = resolveFirebaseEnvironment({
    VITE_USE_EMULATOR: 'true',
    VITE_EMULATOR_HOST: '0.0.0.0',
    VITE_EMULATOR_FIRESTORE_PORT: '8181',
    VITE_EMULATOR_AUTH_PORT: '9191'
  });
  assert(res4.emulatorHost === '0.0.0.0' && res4.emulatorFirestorePort === 8181 && res4.emulatorAuthPort === 9191, '1.6 Override port dan host emulator bekerja dengan presisi');

  // --- KELOMPOK 2: PUBLIC-SAFE NO SILENT FALLBACK & EXPLICIT ENV-INJECTED LEGACY ---
  console.log('\n[Grup 2] Pengujian Public-Safe Config, Anti Silent Fallback, & Explicit Legacy Env:');

  assert(
    !fs.existsSync(path.resolve(process.cwd(), 'firebase-applet-config.json')),
    '2.0a firebase-applet-config.json aktif tidak boleh ada dalam paket publik'
  );
  const exampleConfigPath = path.resolve(process.cwd(), 'firebase-applet-config.example.json');
  assert(fs.existsSync(exampleConfigPath), '2.0b firebase-applet-config.example.json tersedia sebagai template nonaktif');
  const exampleRaw = fs.readFileSync(exampleConfigPath, 'utf8');
  assert(!exampleRaw.includes('AIza' + 'Sy') && !exampleRaw.includes('future-wonder-jwh4c'), '2.0c Template contoh bebas dari API key dan projectId Legacy');

  let prodSilentFallbackBlocked = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'production',
      PROD: true
    });
  } catch (err: any) {
    if (String(err?.message || '').includes('FAIL-CLOSED')) {
      prodSilentFallbackBlocked = true;
    }
  }
  assert(prodSilentFallbackBlocked === true, '2.1 MODE=production tanpa env eksplisit ditolak FAIL-CLOSED (tidak ada silent fallback ke Legacy)');

  let prodEnvFlagBlocked = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'production',
      PROD: true,
      VITE_FIREBASE_ENV: 'production'
    });
  } catch (err: any) {
    if (String(err?.message || '').includes('PRODUCTION LOCK')) {
      prodEnvFlagBlocked = true;
    }
  }
  assert(prodEnvFlagBlocked === true, '2.2 VITE_FIREBASE_ENV=production ditolak keras oleh PRODUCTION LOCK (tanpa fallback ke Legacy)');

  const resLegacy2 = resolveFirebaseEnvironment({
    MODE: 'development',
    DEV: true,
    VITE_FIREBASE_ENV: 'legacy',
    ...MOCK_LEGACY_ENV_VARS,
  });
  assert(resLegacy2.target === 'legacy' && resLegacy2.isLegacy === true, '2.3 VITE_FIREBASE_ENV=legacy dengan VITE_FIREBASE_* eksplisit mengaktifkan target legacy');
  assert(resLegacy2.config.projectId === LEGACY_FIREBASE_PROJECT_ID, '2.4 Config mengarah ke future-wonder-jwh4c');
  assert(
    resLegacy2.config.firestoreDatabaseId === LEGACY_FIRESTORE_DATABASE_ID,
    '2.5 Database ID cocok persis dengan ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283'
  );
  assert(resLegacy2.config.apiKey === MOCK_LEGACY_CLIENT_CONFIG.apiKey, '2.6 Config legacy memuat apiKey dari VITE_FIREBASE_API_KEY (bukan import statis)');
  assert(resLegacy2.isStaging === false && resLegacy2.isProduction === false && resLegacy2.isEmulator === false, '2.6b isStaging/isProduction/isEmulator bernilai false');

  const resLegacy3 = resolveFirebaseEnvironment({
    MODE: 'development',
    DEV: true,
    VITE_ALLOW_LEGACY_IN_DEV: 'true',
    ...MOCK_LEGACY_ENV_VARS,
  });
  assert(resLegacy3.target === 'legacy' && resLegacy3.isLegacy === true, '2.7 VITE_ALLOW_LEGACY_IN_DEV=true dengan VITE_FIREBASE_* mengizinkan target legacy di dev');

  let placeholderKeyRejected = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'development',
      DEV: true,
      VITE_FIREBASE_ENV: 'legacy',
      ...MOCK_LEGACY_ENV_VARS,
      VITE_FIREBASE_API_KEY: 'REPLACE_WITH_FIREBASE_WEB_API_KEY',
    });
  } catch {
    placeholderKeyRejected = true;
  }
  assert(placeholderKeyRejected === true, '2.8 Placeholder apiKey ditolak fail-closed pada mode legacy');

  // --- KELOMPOK 3: PENGHAPUSAN PEMAKSAAN DEFAULT bfa-hub-staging ---
  console.log('\n[Grup 3] Pengujian Penghapusan Pemaksaan Default bfa-hub-staging:');

  let stagingFlagRejected = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'development',
      DEV: true,
      VITE_USE_STAGING: 'true',
      VITE_FIREBASE_ENV: 'staging'
    });
  } catch {
    stagingFlagRejected = true;
  }
  assert(stagingFlagRejected === true, '3.1 VITE_USE_STAGING=true / VITE_FIREBASE_ENV=staging tidak lagi memaksa ke bfa-hub-staging');

  // --- KELOMPOK 4: PRODUCTION LOCK (bfa-hub-production-2026 DITOLAK KERAS) ---
  console.log('\n[Grup 4] Pengujian Fail-Closed Production Lock:');

  let prodLockTriggered = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'production',
      PROD: true,
      VITE_FIREBASE_PROJECT_ID: LOCKED_PRODUCTION_PROJECT_ID,
    });
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK')) {
      prodLockTriggered = true;
    }
  }
  assert(prodLockTriggered === true, '4.1 VITE_FIREBASE_PROJECT_ID=bfa-hub-production-2026 ditolak keras oleh PRODUCTION LOCK');

  let prodLockFirebaseIdTriggered = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'test',
      FIREBASE_PROJECT_ID: LOCKED_PRODUCTION_PROJECT_ID,
    });
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK')) {
      prodLockFirebaseIdTriggered = true;
    }
  }
  assert(prodLockFirebaseIdTriggered === true, '4.1b FIREBASE_PROJECT_ID=bfa-hub-production-2026 ditolak keras oleh PRODUCTION LOCK');

  let prodLockGcloudTriggered = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'development',
      VITE_USE_EMULATOR: 'true',
      GCLOUD_PROJECT: LOCKED_PRODUCTION_PROJECT_ID,
    });
  } catch (err: any) {
    if (err.message.includes('PRODUCTION LOCK')) {
      prodLockGcloudTriggered = true;
    }
  }
  assert(prodLockGcloudTriggered === true, '4.1c GCLOUD_PROJECT=bfa-hub-production-2026 ditolak keras oleh PRODUCTION LOCK meski VITE_USE_EMULATOR=true');

  // Bare development without explicit configuration -> Fail-Closed
  let failClosedTriggered = false;
  let failClosedMessage = '';
  try {
    resolveFirebaseEnvironment({
      MODE: 'development',
      DEV: true
    });
  } catch (err: any) {
    failClosedTriggered = true;
    failClosedMessage = err.message || '';
  }
  assert(failClosedTriggered === true, '4.2 Development tanpa konfigurasi eksplisit ditolak (FAIL-CLOSED)');
  assert(failClosedMessage.includes('[Firebase Guard] FAIL-CLOSED'), '4.3 Pesan error FAIL-CLOSED informatif');

  // --- KELOMPOK 5: TEST SUITE SAFEGUARD ---
  console.log('\n[Grup 5] Pengujian Lingkungan Test Suite:');

  const resTest = resolveFirebaseEnvironment({
    MODE: 'test'
  });
  assert(resTest.target === 'emulator' && resTest.config.projectId === 'demo-bfa-hub', '5.1 Test runner terisolasi ke emulator demo-bfa-hub');
  assert(resTest.emulatorHost === '127.0.0.1' && resTest.emulatorFirestorePort === 8085 && resTest.emulatorAuthPort === 9099, '5.2 Test runner menggunakan port default Firestore 8085 & Auth 9099');

  const resTestOverride = resolveFirebaseEnvironment({
    MODE: 'test',
    VITE_EMULATOR_FIRESTORE_PORT: '8285',
    VITE_EMULATOR_AUTH_PORT: '9299',
  });
  assert(resTestOverride.emulatorFirestorePort === 8285 && resTestOverride.emulatorAuthPort === 9299, '5.3 Test runner menghormati override port emulator');

  // --- KELOMPOK 6: PRIORITAS EMULATOR & VALIDASI CONFIG LEGACY ---
  console.log('\n[Grup 6] Pengujian Prioritas Emulator & Validasi Konfigurasi:');

  const resConf1 = resolveFirebaseEnvironment({
    MODE: 'development',
    DEV: true,
    VITE_USE_EMULATOR: 'true',
    VITE_FIREBASE_ENV: 'legacy'
  });
  assert(resConf1.target === 'emulator' && resConf1.config.projectId === 'demo-bfa-hub' && resConf1.isEmulator === true, '6.1 VITE_USE_EMULATOR=true memprioritaskan emulator lokal demo-bfa-hub');

  let badLegacyDbCaught = false;
  try {
    resolveFirebaseEnvironment({
      MODE: 'development',
      DEV: true,
      VITE_FIREBASE_ENV: 'legacy',
      customLegacyConfig: {
        ...MOCK_LEGACY_CLIENT_CONFIG,
        firestoreDatabaseId: 'ai-studio-bfahubbintangfut-e02d4f35-ecd3-486e-9ee5-9fa5b9a78283', // typo lama
      }
    });
  } catch {
    badLegacyDbCaught = true;
  }
  assert(badLegacyDbCaught === true, '6.2 Typo Database ID lama (e02d4f35 / 9fa5b9a78283) ditolak fail-closed');

  console.log('\n======================================================================');
  console.log(`RINGKASAN PENGUJIAN: ${passed} Lulus, ${failed} Gagal`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runEnvGuardTests();
