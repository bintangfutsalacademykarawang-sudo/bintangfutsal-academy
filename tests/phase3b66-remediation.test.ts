/**
 * BFA HUB — PHASE 3B.6.6 CRITICAL SECURITY & FINANCIAL REMEDIATION TEST SUITE
 *
 * Mencakup verifikasi unit, integrasi HTTP (Supertest), dan transaksi langsung pada
 * FirestoreBackendStore (dengan mock Firestore Transaction yang menegakkan read-before-write):
 * 1. ADV-H-03 — Legacy Password Preservation & Fail-Closed Authentication
 * 2. ADV-H-02 — Partial Payment Cancellation Integrity (InMemory + FirestoreBackendStore Transaction)
 * 3. ADV-H-01 — Login Rate Limiter & Vercel Serverless Proxy Trust (Decoupled Identity/IP Buckets)
 * 4. ADV-M-01 — Coach Schedule Strict Allowlist (managedByAdmin === true)
 * 5. ADV-M-02 — Parent Switch Student Re-Verification (Revoked/Changed WA Phone)
 * 6. ADV-M-03 — Admin Audit Trail Attribution from Verified Firebase ID Token
 * 7. ADV-M-04 — Parent Phone Index & Data Consistency (Variants, Atomic Sync, Zero Orphan Docs)
 * 8. ADV-M-05 — Direct Client SDK Writes Routed via Trusted Backend (/approve, /reject, /reports)
 * 9. ADV-L-01 & ADV-L-02 — Test Parity, Coach Overwrite & userId Match, PVR Missing/Collision IDs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { FieldValue } from 'firebase-admin/firestore';
import {
  InMemoryBackendStore,
  TrustedBackendService,
  UNIFORM_PARENT_AUTH_ERROR_MESSAGE,
  getTodayWibDate,
} from '../src/server/trustedBackendService';
import { FirestoreBackendStore } from '../src/server/firestoreBackendStore';
import { createBackendRouter, type RouterRateLimiter } from '../src/server/backendRouter';
import { SlidingWindowLoginRateLimiter, hashPhoneForIndex } from '../src/server/loginRateLimiter';
import {
  InMemoryRateLimitStore,
  UpstashRedisRateLimitStore,
  DistributedLoginRateLimiter,
  FailClosedUnconfiguredRateLimiter,
} from '../src/server/rateLimitStore';
import { hashPasswordAsync, verifyPasswordHashAsync, isPasswordHash } from '../src/server/passwordHash';
import { buildLegacyPhoneQueryVariants, normalizePhoneNumber } from '../src/utils/phoneUtils';
import { Student, Invoice, CashMutation, PaymentVerificationRequest } from '../src/types';
import { InvoicePayment } from '../src/types/finance';

/**
 * Harness Mock Firestore untuk menguji metode transaksi nyata pada FirestoreBackendStore
 * (termasuk penegakan ketat aturan Firestore: seluruh transaction.get WAJIB sebelum write).
 */
class TransactionalMockFirestore {
  public docs = new Map<string, Record<string, any>>();
  public versions = new Map<string, number>();
  public failOnNextCommit = false;
  public retryCount = 0;
  public onAfterFirstTransactionRead?: () => Promise<void> | void;

  private bumpVersion(pathStr: string): void {
    this.versions.set(pathStr, (this.versions.get(pathStr) || 0) + 1);
  }

  private applyFieldValues(existing: Record<string, any> | undefined, incoming: Record<string, any>, merge: boolean): Record<string, any> {
    const base = merge && existing ? { ...existing } : {};
    for (const [k, v] of Object.entries(incoming)) {
      if (
        v === FieldValue.delete() ||
        (v &&
          typeof v === 'object' &&
          ((v.constructor && v.constructor.name.includes('DeleteTransform')) ||
            (v as any)._methodName === 'FieldValue.delete'))
      ) {
        delete base[k];
      } else if (v && typeof v === 'object' && Array.isArray((v as any).elements)) {
        const methodName = String((v as any).constructor?.name || (v as any)._methodName || '');
        const arr = Array.isArray(base[k]) ? [...base[k]] : [];
        if (methodName.includes('Union')) {
          for (const el of (v as any).elements) {
            if (!arr.includes(el)) arr.push(el);
          }
        } else if (methodName.includes('Remove')) {
          base[k] = arr.filter((item) => !(v as any).elements.includes(item));
          continue;
        }
        base[k] = arr;
      } else {
        base[k] = structuredClone(v);
      }
    }
    return base;
  }

  public docRef(pathStr: string): any {
    const parts = pathStr.split('/');
    const id = parts[parts.length - 1];
    const self = this;
    return {
      id,
      path: pathStr,
      async get() {
        const data = self.docs.get(pathStr);
        return {
          id,
          ref: self.docRef(pathStr),
          exists: data !== undefined,
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      async set(data: Record<string, any>, opts?: { merge?: boolean }) {
        const next = self.applyFieldValues(self.docs.get(pathStr), data, Boolean(opts?.merge));
        self.docs.set(pathStr, next);
        self.bumpVersion(pathStr);
      },
      async delete() {
        self.docs.delete(pathStr);
        self.bumpVersion(pathStr);
      },
      collection(subColl: string) {
        return self.collection(`${pathStr}/${subColl}`);
      },
    };
  }

  public collection(collPath: string): any {
    const self = this;
    const buildQuery = (filters: Array<{ field: string; op: string; val: any }> = []) => ({
      where(field: string, op: string, val: any) {
        return buildQuery([...filters, { field, op, val }]);
      },
      limit(_n: number) {
        return this;
      },
      async get() {
        const prefix = `${collPath}/`;
        const matchedDocs: any[] = [];
        for (const [k, v] of self.docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue; // skip subcollection docs
          const ok = filters.every((f) => {
            if (f.op === '==') return v[f.field] === f.val;
            if (f.op === 'in' && Array.isArray(f.val)) return f.val.includes(v[f.field]);
            return false;
          });
          if (ok) {
            matchedDocs.push({
              id: rest,
              ref: self.docRef(k),
              exists: true,
              data: () => structuredClone(v),
            });
          }
        }
        return {
          docs: matchedDocs,
          empty: matchedDocs.length === 0,
          size: matchedDocs.length,
          forEach(cb: (d: any) => void) {
            matchedDocs.forEach(cb);
          },
        };
      },
    });

    return {
      ...buildQuery([]),
      doc(docId: string) {
        return self.docRef(`${collPath}/${docId}`);
      },
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const maxAttempts = 5;
    const self = this;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const staged = new Map<string, Record<string, any> | null>();
      const readVersions = new Map<string, number>();
      let writeStarted = false;
      let hookTriggered = false;

      const tx = {
        async get(refOrColl: any) {
          if (writeStarted) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          if (typeof refOrColl.path === 'string') {
            readVersions.set(refOrColl.path, self.versions.get(refOrColl.path) || 0);
            const data = self.docs.get(refOrColl.path);
            if (!hookTriggered && self.onAfterFirstTransactionRead) {
              hookTriggered = true;
              const hook = self.onAfterFirstTransactionRead;
              self.onAfterFirstTransactionRead = undefined;
              await hook();
            }
            return {
              id: refOrColl.id,
              ref: refOrColl,
              exists: data !== undefined,
              data: () => (data ? structuredClone(data) : undefined),
            };
          }
          return await refOrColl.get();
        },
        set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
          writeStarted = true;
          const base = staged.has(ref.path)
            ? (staged.get(ref.path) || undefined)
            : self.docs.get(ref.path);
          const next = self.applyFieldValues(base, data, Boolean(opts?.merge));
          staged.set(ref.path, next);
        },
        delete(ref: any) {
          writeStarted = true;
          staged.set(ref.path, null);
        },
      };

      const result = await fn(tx);
      if (self.failOnNextCommit) {
        self.failOnNextCommit = false;
        throw new Error('TRANSACTION_COMMIT_ABORTED: Simulated Firestore commit failure');
      }

      // Check optimistic concurrency versions for all read documents
      let hasConflict = false;
      for (const [docPath, readVer] of readVersions.entries()) {
        const currentVer = self.versions.get(docPath) || 0;
        if (currentVer !== readVer) {
          hasConflict = true;
          break;
        }
      }

      if (hasConflict) {
        if (attempt === maxAttempts) {
          throw new Error('ABORTED: Too much contention on these documents. Please try again.');
        }
        self.retryCount++;
        continue;
      }

      for (const [k, v] of staged.entries()) {
        if (v === null) {
          self.docs.delete(k);
        } else {
          self.docs.set(k, v);
        }
        self.bumpVersion(k);
      }
      return result;
    }

    throw new Error('ABORTED: Transaction exceeded max retry attempts');
  }
}

function createRealFirestoreBackendStoreWithMockDb(): {
  store: FirestoreBackendStore;
  mockDb: TransactionalMockFirestore;
} {
  const mockDb = new TransactionalMockFirestore();
  const store = Object.create(FirestoreBackendStore.prototype) as FirestoreBackendStore;
  (store as any).projectId = 'bfa-hub-emulator-test';
  (store as any).databaseId = '(default)';
  (store as any).db = mockDb;
  return { store, mockDb };
}

function buildStudent(overrides: Partial<Student> = {}): Student {
  return {
    id: overrides.id || 'BFA-016',
    name: overrides.name || 'Atlet BFA 016',
    birthPlace: overrides.birthPlace ?? '',
    birthDate: overrides.birthDate ?? '',
    gender: overrides.gender || 'L',
    parentName: overrides.parentName || 'Wali 016',
    phone: overrides.phone ?? '',
    classGroupId: overrides.classGroupId || 'U11',
    status: overrides.status || 'Aktif',
    joinedDate: overrides.joinedDate || '2025-01-10',
    avatar: overrides.avatar || '',
    documents: overrides.documents || { kk: 'Belum diunggah', akte: 'Belum diunggah' },
    jerseyNumber: overrides.jerseyNumber ?? 10,
    registrationStatus: overrides.registrationStatus || 'DISETUJUI',
    hasCustomPassword: overrides.hasCustomPassword ?? false,
    ...overrides,
  } as Student;
}

function buildTestApp(
  store: InMemoryBackendStore,
  service?: TrustedBackendService,
  loginRateLimiter?: RouterRateLimiter,
  extraOptions?: {
    parentPasswordRateLimiter?: RouterRateLimiter;
    parentSwitchRateLimiter?: RouterRateLimiter;
    rateLimitEnv?: Record<string, string | undefined>;
    onTokenVerify?: (token: string) => void;
  }
) {
  const app = express();
  app.use(express.json());
  const router = createBackendRouter({
    store,
    service,
    env: 'legacy',
    loginRateLimiter,
    parentPasswordRateLimiter: extraOptions?.parentPasswordRateLimiter,
    parentSwitchRateLimiter: extraOptions?.parentSwitchRateLimiter,
    rateLimitEnv: extraOptions?.rateLimitEnv,
    tokenVerifier: async (token: string) => {
      extraOptions?.onTokenVerify?.(token);
      if (token === 'admin') {
        return { uid: 'uid-admin-1', email: 'admin.verified@bfahub.id', claims: { role: 'admin', admin: true, email: 'admin.verified@bfahub.id' } };
      }
      if (token === 'coach-u11') {
        return { uid: 'uid-coach-u11', email: 'coach.u11@bfahub.id', claims: { role: 'coach', coach: true } };
      }
      if (token === 'parent-016') {
        const expectedUid = `parent_${hashPhoneForIndex('081200000160').slice(0, 20)}`;
        return {
          uid: expectedUid,
          email: 'parent016@bfahub.id',
          claims: { role: 'parent', parent: true, studentId: 'BFA-016', studentIds: ['BFA-016', 'BFA-017'] },
        };
      }
      if (token === 'parent-999') {
        const expectedUid = `parent_${hashPhoneForIndex('081299998888').slice(0, 20)}`;
        return {
          uid: expectedUid,
          email: 'parent999@bfahub.id',
          claims: { role: 'parent', parent: true, studentId: 'BFA-999', studentIds: ['BFA-999'] },
        };
      }
      throw Object.assign(new Error('Invalid token'), { statusCode: 401, code: 'INVALID_TOKEN' });
    },
  });
  app.use('/api', router);
  return app;
}

async function runPhase3b66Suite() {
  console.log('======================================================================');
  console.log('🛡️ BFA HUB — PHASE 3B.6.6 CRITICAL SECURITY & FINANCIAL REMEDIATION SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  };

  // =========================================================================
  // 1. ADV-H-03: LEGACY PASSWORD PRESERVATION & FAIL-CLOSED AUTHENTICATION
  // =========================================================================
  console.log('[1. ADV-H-03] Legacy Password Preservation & Fail-Closed Authentication:');

  await test('[IN-MEMORY & EXPRESS] ADV-H-03.1: updateStudentByAdmin memigrasikan customPassword legacy di root ke scrypt hash /private/security dan mempertahankan hasCustomPassword: true', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(
      buildStudent({
        id: 'BFA-LEG-01',
        name: 'Siswa Legacy Sandi',
        phone: '081288880001',
        customPassword: 'LegacySecretPass2026!',
        hasCustomPassword: true,
      })
    );
    await store.syncParentPhoneIndex('BFA-LEG-01', null, '081288880001');

    const service = new TrustedBackendService(store, 'legacy');
    const updated = await service.updateStudentByAdmin(
      'BFA-LEG-01',
      { name: 'Siswa Legacy Sandi Updated', jerseyNumber: 99 },
      'admin.verified@bfahub.id'
    );

    assert.equal(updated.name, 'Siswa Legacy Sandi Updated');
    assert.equal(updated.jerseyNumber, 99);
    assert.equal(updated.hasCustomPassword, true, 'hasCustomPassword WAJIB tetap true setelah update profil');

    const rootAfter = await store.getStudent('BFA-LEG-01');
    assert.equal((rootAfter as any)?.customPassword, undefined, 'customPassword plaintext di root wajib dihapus setelah dimigrasikan');
    assert.equal(rootAfter?.hasCustomPassword, true);

    const secAfter = await store.getStudentSecurity('BFA-LEG-01');
    assert.ok(secAfter && isPasswordHash(secAfter.passwordHash), 'Hash scrypt wajib tersimpan di /private/security');
    assert.equal(await verifyPasswordHashAsync('LegacySecretPass2026!', secAfter!.passwordHash!), true);
    assert.equal(secAfter?.updatedBy, 'admin.verified@bfahub.id');

    // Login tanpa password wajib ditolak (401 INVALID_CREDENTIALS)
    const noPassLogin = await service.authenticateParentAndIssueToken({
      phone: '081288880001',
      studentId: 'BFA-LEG-01',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });
    assert.equal(noPassLogin.success, false);
    assert.equal(noPassLogin.status, 'INVALID_CREDENTIALS');

    // Login dengan password salah wajib ditolak
    const wrongPassLogin = await service.authenticateParentAndIssueToken({
      phone: '081288880001',
      studentId: 'BFA-LEG-01',
      password: 'PasswordSalah123',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });
    assert.equal(wrongPassLogin.success, false);

    // Login dengan password legacy yang benar wajib berhasil
    const okLogin = await service.authenticateParentAndIssueToken({
      phone: '081288880001',
      studentId: 'BFA-LEG-01',
      password: 'LegacySecretPass2026!',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });
    assert.equal(okLogin.success, true);
  });

  await test('[IN-MEMORY UNIT] ADV-H-03.2: Akun dengan hasCustomPassword: true tetapi tanpa passwordHash wajib FAIL-CLOSED (menolak login tanpa password & menolak perubahan sandi tanpa reset Admin)', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(
      buildStudent({
        id: 'BFA-BROKEN-SEC',
        name: 'Siswa Broken Security',
        hasCustomPassword: true,
      })
    );
    await store.saveStudentPii('BFA-BROKEN-SEC', { phone: '081288880002' });
    await store.syncParentPhoneIndex('BFA-BROKEN-SEC', null, '081288880002');
    // Sengaja TIDAK mengisi /private/security maupun root.customPassword

    const service = new TrustedBackendService(store, 'legacy');

    // 1. Login tanpa password -> FAIL-CLOSED 401 INVALID_CREDENTIALS
    const loginNoPass = await service.authenticateParentAndIssueToken({
      phone: '081288880002',
      studentId: 'BFA-BROKEN-SEC',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });
    assert.equal(loginNoPass.success, false);
    assert.equal(loginNoPass.status, 'INVALID_CREDENTIALS');

    // 2. Login dengan password apa pun -> FAIL-CLOSED 401 INVALID_CREDENTIALS
    const loginWithPass = await service.authenticateParentAndIssueToken({
      phone: '081288880002',
      studentId: 'BFA-BROKEN-SEC',
      password: 'TryAnyPassword123!',
      customTokenSigner: async ({ uid }) => `token-${uid}`,
    });
    assert.equal(loginWithPass.success, false);
    assert.equal(loginWithPass.status, 'INVALID_CREDENTIALS');

    // 3. Parent mencoba changeStudentPasswordByParent tanpa currentPassword -> FAIL-CLOSED 403 PASSWORD_MIGRATION_REQUIRED
    await assert.rejects(
      () => service.changeStudentPasswordByParent('BFA-BROKEN-SEC', '', 'HackNewPass2026!'),
      (err: any) => err?.statusCode === 403 && err?.code === 'PASSWORD_MIGRATION_REQUIRED'
    );
  });

  await test('[FIRESTORE TRANSACTION & ROLLBACK] ADV-H-03.3: Kegagalan penulisan /private/security membatalkan penghapusan customPassword di root dan tidak meninggalkan akun tanpa password', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    mockDb.docs.set('students/BFA-TX-SEC', {
      ...buildStudent({
        id: 'BFA-TX-SEC',
        name: 'Siswa Transaksi',
        phone: '081288880003',
        customPassword: 'TxPassword2026!',
        hasCustomPassword: false,
      }),
    });

    const service = new TrustedBackendService(store, 'legacy');

    // Simulasikan kegagalan commit transaksi
    mockDb.failOnNextCommit = true;
    await assert.rejects(
      () => service.updateStudentByAdmin('BFA-TX-SEC', { name: 'Gagal Commit' }, 'admin@bfahub.id'),
      /TRANSACTION_COMMIT_ABORTED/
    );

    // Pastikan dokumen root masih utuh menyimpan customPassword dan belum kehilangan proteksi
    const preservedRoot = await store.getStudent('BFA-TX-SEC');
    assert.equal((preservedRoot as any)?.customPassword, 'TxPassword2026!');
    assert.equal(preservedRoot?.name, 'Siswa Transaksi');

    // Jalankan ulang saat transaksi sehat -> migrasi berhasil atomik
    const migrated = await service.updateStudentByAdmin('BFA-TX-SEC', { name: 'Berhasil Commit' }, 'admin@bfahub.id');
    assert.equal(migrated.name, 'Berhasil Commit');
    assert.equal(migrated.hasCustomPassword, true);

    const rootAfter = await store.getStudent('BFA-TX-SEC');
    assert.equal((rootAfter as any)?.customPassword, undefined);
    const secAfter = await store.getStudentSecurity('BFA-TX-SEC');
    assert.ok(secAfter && isPasswordHash(secAfter.passwordHash));
    assert.equal(await verifyPasswordHashAsync('TxPassword2026!', secAfter!.passwordHash!), true);
  });

  // =========================================================================
  // 2. ADV-H-02: PARTIAL PAYMENT CANCELLATION INTEGRITY
  // =========================================================================
  console.log('\n[2. ADV-H-02] Partial Payment Cancellation Integrity (InMemory & FirestoreBackendStore):');

  await test('[FIRESTORE TRANSACTION] ADV-H-02.1: FirestoreBackendStore.cancelInvoicePaymentAtomicTransaction pada tagihan Rp150.000 dengan PAY-1 (Rp50.000) + PAY-2 (Rp100.000) HANYA menghapus PAY-1 & MUT_PAY-1 dan menjaga PAY-2 & MUT_PAY-2 utuh', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    // Setup tagihan Rp 150.000
    await store.saveInvoice({
      id: 'INV-PARTIAL-150',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'November 2026',
      amount: 150000,
      paidAmount: 0,
      remainingAmount: 150000,
      status: 'BELUM BAYAR',
      dueDate: '2026-11-10',
      createdAt: '2026-11-01',
    });

    // Cicilan 1: PAY-1 Rp 50.000
    const pay1Res = await service.processInvoicePaymentAtomic({
      paymentId: 'PAY-1',
      invoiceId: 'INV-PARTIAL-150',
      amount: 50000,
      paymentMethod: 'Tunai',
      paymentDate: '2026-11-02',
      staffName: 'admin.verified@bfahub.id',
    });
    assert.equal(pay1Res.invoice.status, 'SEBAGIAN');
    assert.equal(pay1Res.invoice.paidAmount, 50000);
    assert.equal(pay1Res.invoice.remainingAmount, 100000);

    // Cicilan 2: PAY-2 Rp 100.000
    const pay2Res = await service.processInvoicePaymentAtomic({
      paymentId: 'PAY-2',
      invoiceId: 'INV-PARTIAL-150',
      amount: 100000,
      paymentMethod: 'Transfer Bank',
      paymentDate: '2026-11-05',
      staffName: 'admin.verified@bfahub.id',
    });
    assert.equal(pay2Res.invoice.status, 'LUNAS');
    assert.equal(pay2Res.invoice.paidAmount, 150000);
    assert.equal(pay2Res.invoice.remainingAmount, 0);

    // Batalkan PAY-1 saja melalui FirestoreBackendStore.cancelInvoicePaymentAtomicTransaction
    const cancel1 = await service.cancelInvoicePaymentAtomic({
      invoiceId: 'INV-PARTIAL-150',
      paymentId: 'PAY-1',
      staffName: 'admin.verified@bfahub.id',
      reason: 'Koreksi Cicilan 1',
    });

    assert.equal(cancel1.success, true);
    assert.equal(cancel1.cancelledPaymentId, 'PAY-1');
    assert.equal(cancel1.cancelledAmount, 50000);
    assert.equal(cancel1.newPaidAmount, 100000);
    assert.equal(cancel1.newRemainingAmount, 50000);
    assert.equal(cancel1.newStatus, 'SEBAGIAN');

    // Verifikasi dokumen di FirestoreBackendStore
    assert.equal(await store.getInvoicePayment('PAY-1'), null, 'PAY-1 harus terhapus');
    assert.equal(await store.getCashMutation('MUT_PAY-1'), null, 'MUT_PAY-1 harus terhapus');

    const preservedPay2 = await store.getInvoicePayment('PAY-2');
    const preservedMut2 = await store.getCashMutation('MUT_PAY-2');
    assert.ok(preservedPay2, 'PAY-2 WAJIB tetap ada di invoicePayments');
    assert.equal(preservedPay2?.amount, 100000);
    assert.ok(preservedMut2, 'MUT_PAY-2 WAJIB tetap ada di cashMutations');
    assert.equal(preservedMut2?.amount, 100000);

    const invAfterCancel1 = await store.getInvoice('INV-PARTIAL-150');
    assert.equal(invAfterCancel1?.paidAmount, 100000);
    assert.equal(invAfterCancel1?.remainingAmount, 50000);
    assert.equal(invAfterCancel1?.status, 'SEBAGIAN');
    assert.equal(invAfterCancel1?.payments?.length, 1);
    assert.equal(invAfterCancel1?.payments?.[0]?.id, 'PAY-2');

    // Negative: Pembatalan dengan paymentId tidak valid (atau PAY-1 yang sudah dihapus) saat masih ada PAY-2 -> 404 NOT_FOUND tanpa merusak saldo!
    await assert.rejects(
      () =>
        service.cancelInvoicePaymentAtomic({
          invoiceId: 'INV-PARTIAL-150',
          paymentId: 'PAY-INVALID-999',
          staffName: 'admin.verified@bfahub.id',
        }),
      (err: any) => err?.statusCode === 404 || String(err?.message).includes('NOT_FOUND')
    );

    const invStillIntact = await store.getInvoice('INV-PARTIAL-150');
    assert.equal(invStillIntact?.paidAmount, 100000, 'paidAmount tidak boleh ter-reset oleh paymentId tidak valid');
    assert.ok(await store.getCashMutation('MUT_PAY-2'), 'MUT_PAY-2 tetap utuh');

    // Simulasi kegagalan transaksi saat membatalkan PAY-2 -> rollback atomik
    mockDb.failOnNextCommit = true;
    await assert.rejects(
      () =>
        service.cancelInvoicePaymentAtomic({
          invoiceId: 'INV-PARTIAL-150',
          paymentId: 'PAY-2',
          staffName: 'admin.verified@bfahub.id',
        }),
      /TRANSACTION_COMMIT_ABORTED/
    );
    assert.ok(await store.getInvoicePayment('PAY-2'), 'PAY-2 harus tetap ada setelah rollback');
    assert.ok(await store.getCashMutation('MUT_PAY-2'), 'MUT_PAY-2 harus tetap ada setelah rollback');

    // Sekarang batalkan PAY-2 hingga tagihan kembali BELUM BAYAR
    const cancel2 = await service.cancelInvoicePaymentAtomic({
      invoiceId: 'INV-PARTIAL-150',
      paymentId: 'PAY-2',
      staffName: 'admin.verified@bfahub.id',
      reason: 'Koreksi Cicilan 2',
    });
    assert.equal(cancel2.newPaidAmount, 0);
    assert.equal(cancel2.newRemainingAmount, 150000);
    assert.equal(cancel2.newStatus, 'BELUM BAYAR');
    assert.equal(await store.getInvoicePayment('PAY-2'), null);
    assert.equal(await store.getCashMutation('MUT_PAY-2'), null);

    // Idempotent retry pada invoice yang sudah BELUM BAYAR (0 paid)
    const retryCancel = await service.cancelInvoicePaymentAtomic({
      invoiceId: 'INV-PARTIAL-150',
      paymentId: 'PAY-2',
      staffName: 'admin.verified@bfahub.id',
    });
    assert.equal(retryCancel.success, true);
    assert.equal(retryCancel.cancelledAmount, 0);
    assert.equal(retryCancel.newPaidAmount, 0);
  });

  await test('[IN-MEMORY PARITY] ADV-H-02.2: InMemoryBackendStore.cancelInvoicePaymentAtomic memiliki perilaku identik untuk partial payment cancellation', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy');

    await store.saveInvoice({
      id: 'INV-MEM-150',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'Desember 2026',
      amount: 150000,
      paidAmount: 0,
      remainingAmount: 150000,
      status: 'BELUM BAYAR',
      dueDate: '2026-12-10',
      createdAt: '2026-12-01',
    });

    await service.processInvoicePaymentAtomic({
      paymentId: 'PAY-M1',
      invoiceId: 'INV-MEM-150',
      amount: 50000,
      paymentMethod: 'Tunai',
      paymentDate: '2026-12-02',
    });
    await service.processInvoicePaymentAtomic({
      paymentId: 'PAY-M2',
      invoiceId: 'INV-MEM-150',
      amount: 100000,
      paymentMethod: 'Transfer',
      paymentDate: '2026-12-03',
    });

    const c1 = await service.cancelInvoicePaymentAtomic({
      invoiceId: 'INV-MEM-150',
      paymentId: 'PAY-M1',
    });
    assert.equal(c1.newPaidAmount, 100000);
    assert.equal(c1.newRemainingAmount, 50000);
    assert.equal(c1.newStatus, 'SEBAGIAN');
    assert.equal(await store.getCashMutation('MUT_PAY-M1'), null);
    assert.ok(await store.getCashMutation('MUT_PAY-M2'), 'MUT_PAY-M2 di InMemoryStore wajib tetap utuh');
  });

  // =========================================================================
  // 3. ADV-H-01: LOGIN RATE LIMITER & VERCEL SERVERLESS PROXY TRUST
  // =========================================================================
  console.log('\n[3. ADV-H-01] Login Rate Limiter & Vercel Serverless Proxy Trust:');

  await test('[IN-MEMORY & EXPRESS] ADV-H-01.1: Rotasi / spoofing X-Forwarded-For TIDAK dapat membypass batas per-identitas (IDENTITY_LIMIT) dan flood 6.000 IP tidak menghapus bucket identitas', async () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIpAttempts: 10,
      maxIdentityAttempts: 4,
    });

    // 1. Skenario: IP berubah pada setiap request, tetapi target akun (phone + studentId) sama
    for (let i = 1; i <= 4; i++) {
      const res = limiter.checkAndConsume({
        sourceIp: `203.0.113.${i}`,
        phone: '081200000160',
        studentId: 'BFA-016',
      });
      assert.equal(res.allowed, true, `Percobaan ke-${i} harus diizinkan`);
    }

    // Percobaan ke-5 dari IP baru untuk akun yang sama WAJIB diblokir oleh IDENTITY_LIMIT!
    const blockedByIdentity = limiter.checkAndConsume({
      sourceIp: '198.51.100.99',
      phone: '081200000160',
      studentId: 'BFA-016',
    });
    assert.equal(blockedByIdentity.allowed, false);
    assert.equal(blockedByIdentity.reason, 'IDENTITY_LIMIT');
    assert.ok(blockedByIdentity.retryAfterSeconds >= 1);

    // 2. Skenario Eviction Resistance: Banjiri limiter dengan 6.000 IP unik berbeda (> MAX_IP_BUCKETS = 5000)
    for (let i = 0; i < 6000; i++) {
      limiter.checkAndConsume({
        sourceIp: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`,
        phone: '',
        studentId: '',
      });
    }
    assert.ok((limiter as any).ipBuckets.size <= 5000, 'ipBuckets harus tetap dibatasi <= 5000');

    // Akun korban yang terkunci di identityBuckets TIDAK BOLEH ikut ter-evict oleh flood IP!
    const stillLockedAfterIpFlood = limiter.checkAndConsume({
      sourceIp: '192.0.2.77',
      phone: '081200000160',
      studentId: 'BFA-016',
    });
    assert.equal(stillLockedAfterIpFlood.allowed, false, 'Identity bucket tidak boleh ter-evict oleh flood IP');
    assert.equal(stillLockedAfterIpFlood.reason, 'IDENTITY_LIMIT');
  });

  await test('[EXPRESS/SUPERTEST INTEGRATION] ADV-H-01.2: Express router mengabaikan header X-Forwarded-For palsu dari client dan memblokir brute-force dengan HTTP 429', async () => {
    const store = new InMemoryBackendStore();
    const service = new TrustedBackendService(store, 'legacy');
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIpAttempts: 5,
      maxIdentityAttempts: 3,
    });
    const app = buildTestApp(store, service, limiter);

    // Penyerang mengirim X-Forwarded-For palsu yang berbeda-beda pada setiap request
    for (let i = 1; i <= 3; i++) {
      const r = await request(app)
        .post('/api/auth/login-parent')
        .set('X-Forwarded-For', `1.2.3.${i}`)
        .send({ phone: '081200000160', studentId: 'BFA-016', password: `guess-${i}` });
      assert.equal(r.status, 401);
    }

    // Request ke-4 dengan X-Forwarded-For baru tetap terkena 429 RATE_LIMITED!
    const r4 = await request(app)
      .post('/api/auth/login-parent')
      .set('X-Forwarded-For', '9.9.9.9')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'guess-4' });
    assert.equal(r4.status, 429);
    assert.equal(r4.body.error?.code, 'RATE_LIMITED');
  });

  // =========================================================================
  // 4. ADV-M-01: COACH SCHEDULE STRICT ALLOWLIST
  // =========================================================================
  console.log('\n[4. ADV-M-01] Coach Schedule Strict Allowlist (managedByAdmin === true):');

  await test('[IN-MEMORY & FIRESTORE TX] ADV-M-01.1: Jadwal legacy/tanpa managedByAdmin: true ditolak untuk otorisasi presensi Coach (403 COACH_SCOPE_DENIED)', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const today = getTodayWibDate();
    mockDb.docs.set('students/BFA-016', buildStudent({ id: 'BFA-016', classGroupId: 'U15' }));
    // Coach memiliki assignedClassIds U11, tapi ada jadwal U15 di database tanpa managedByAdmin: true
    await store.saveCoach({
      id: 'COACH-1',
      uid: 'uid-coach-u11',
      name: 'Coach U11',
      role: 'Head Coach',
      classGroups: ['U11'],
      status: 'Aktif',
    } as any);
    await store.saveTrainingSchedule({
      id: 'SCH-LEGACY-NO-FLAG',
      day: 'Rabu',
      date: today,
      startTime: '15:30',
      endTime: '17:00',
      classGroupId: 'U15',
      field: 'Lapangan 1',
      coaches: ['Coach U11'],
      // managedByAdmin: undefined (dokumen legacy / tidak memiliki flag eksplisit true)
    } as any);

    const service = new TrustedBackendService(store, 'legacy');
    await assert.rejects(
      () =>
        service.recordAttendanceWithFeeTransaction(
          { studentId: 'BFA-016', date: today, status: 'HADIR' },
          { uid: 'uid-coach-u11', role: 'coach' }
        ),
      (err: any) => err?.statusCode === 403 && err?.code === 'COACH_SCOPE_FORBIDDEN'
    );

    // Setelah Admin menyimpan jadwal resmi (managedByAdmin === true), Coach diizinkan
    await service.saveTrainingScheduleByAdmin(
      {
        id: 'SCH-ADMIN-VERIFIED',
        date: today,
        startTime: '15:30',
        endTime: '17:00',
        classGroupId: 'U15',
        coaches: ['Coach U11'],
      } as any,
      'admin.verified@bfahub.id'
    );

    const allowedRes = await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: today, status: 'HADIR', checkInTime: '15:35' },
      { uid: 'uid-coach-u11', role: 'coach' }
    );
    assert.equal(allowedRes.attendance.status, 'HADIR');
  });

  // =========================================================================
  // 5. ADV-M-02: PARENT SWITCH STUDENT RE-VERIFICATION
  // =========================================================================
  console.log('\n[5. ADV-M-02] Parent Switch Student Re-Verification:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] ADV-M-02.1: switchParentStudentAndIssueToken menolak 403 PERMISSION_DENIED jika nomor WA siswa target telah diubah Admin ke keluarga lain', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak', phone: '' }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik', phone: '' }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = (params) =>
      origSwitch({ ...params, customTokenSigner: async ({ uid }) => `switched-${uid}` });

    const app = buildTestApp(store, service);

    // Admin mengubah nomor WA BFA-017 ke nomor keluarga baru (081399998888)
    await service.updateStudentByAdmin('BFA-017', { phone: '081399998888' }, 'admin.verified@bfahub.id');

    // Token lama Parent masih memuat claims.studentIds: ['BFA-016', 'BFA-017']
    // Saat Parent mencoba switch ke BFA-017, backend WAJIB menolak 403 PERMISSION_DENIED dan tidak membocorkan nomor baru!
    const res = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });

    assert.equal(res.status, 403);
    assert.equal(res.body.error?.code, 'PERMISSION_DENIED');
    assert.ok(!JSON.stringify(res.body).includes('081399998888'), 'Nomor WA baru dilarang bocor');
  });

  // =========================================================================
  // 6. ADV-M-03: ADMIN AUDIT TRAIL ATTRIBUTION
  // =========================================================================
  console.log('\n[6. ADV-M-03] Admin Audit Trail Attribution from Verified Firebase ID Token:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] ADV-M-03.1: Seluruh endpoint keuangan & sandi mengabaikan staffName/verifiedBy palsu di req.body dan mencatat email/uid dari token Admin terverifikasi', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016' }));
    await store.saveInvoice({
      id: 'INV-AUDIT-01',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      type: 'Bulanan',
      period: 'November 2026',
      amount: 150000,
      paidAmount: 0,
      remainingAmount: 150000,
      status: 'BELUM BAYAR',
      dueDate: '2026-11-10',
      createdAt: '2026-11-01',
    });

    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    // 1. /api/invoices/pay dengan staffName palsu
    const payRes = await request(app)
      .post('/api/invoices/pay')
      .set('Authorization', 'Bearer admin')
      .send({
        paymentId: 'PAY-AUD-1',
        invoiceId: 'INV-AUDIT-01',
        amount: 50000,
        paymentMethod: 'Tunai',
        paymentDate: '2026-11-02',
        staffName: 'FAKE_FORGED_STAFF',
        staff: 'FAKE_FORGED_STAFF',
      });
    assert.equal(payRes.status, 200);
    assert.equal(payRes.body.payment.staff, 'admin.verified@bfahub.id');
    assert.equal(payRes.body.mutation.staff, 'admin.verified@bfahub.id');

    // 2. /api/cash-mutations dengan staff palsu
    const mutRes = await request(app)
      .post('/api/cash-mutations')
      .set('Authorization', 'Bearer admin')
      .send({
        id: 'MUT-MANUAL-AUD',
        date: '2026-11-02',
        type: 'Pengeluaran',
        category: 'Operasional',
        amount: 25000,
        note: 'Beli Air Mineral',
        method: 'Tunai',
        staff: 'FORGED_CASHIER_NAME',
      });
    assert.equal(mutRes.status, 200);
    assert.equal(mutRes.body.mutation.staff, 'admin.verified@bfahub.id');

    // 3. /api/students/:studentId/password dengan staffName palsu
    const passRes = await request(app)
      .post('/api/students/BFA-016/password')
      .set('Authorization', 'Bearer admin')
      .send({
        password: 'NewVerifiedPass2026!',
        staffName: 'FORGED_ADMIN_PASS',
      });
    assert.equal(passRes.status, 200);
    const sec = await store.getStudentSecurity('BFA-016');
    assert.equal(sec?.updatedBy, 'admin.verified@bfahub.id');

    // 4. /api/payment-verifications/approve & /reject dengan verifiedBy/staffName palsu
    await store.savePaymentVerification({
      id: 'PVR-AUD-1',
      referenceNumber: 'REF-1',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      amount: 50000,
      paymentMethod: 'Transfer',
      invoiceIds: ['INV-AUDIT-01'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-03T10:00:00Z',
    });
    const appRes = await request(app)
      .post('/api/payment-verifications/approve')
      .set('Authorization', 'Bearer admin')
      .send({
        requestId: 'PVR-AUD-1',
        verifiedBy: 'FORGED_APPROVER',
      });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body.request.verifiedBy, 'admin.verified@bfahub.id');

    // 5. /api/invoices/cancel-payment dengan staffName palsu
    const cancelRes = await request(app)
      .post('/api/invoices/cancel-payment')
      .set('Authorization', 'Bearer admin')
      .send({
        invoiceId: 'INV-AUDIT-01',
        paymentId: 'PAY_PVR-AUD-1_INV-AUDIT-01',
        staffName: 'FORGED_CANCELLER',
      });
    assert.equal(cancelRes.status, 200);
    const pvrAfterCancel = await store.getPaymentVerification('PVR-AUD-1');
    assert.equal(pvrAfterCancel?.cancelledBy, 'admin.verified@bfahub.id');
  });

  // =========================================================================
  // 7. ADV-M-04: PARENT PHONE INDEX & DATA CONSISTENCY
  // =========================================================================
  console.log('\n[7. ADV-M-04] Parent Phone Index & Data Consistency:');

  await test('[FIRESTORE TRANSACTION] ADV-M-04.1: Perubahan nomor WA membersihkan hash lama dari root & /private/pii, menghapus dokumen index kosong, dan mendukung varian format legacy', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    // Siswa memiliki nomor lama berbeda di root ('+62 812-1111-2222') dan di /private/pii ('0812-3333-4444')
    const hashRootOld = hashPhoneForIndex(normalizePhoneNumber('+62 812-1111-2222'));
    const hashPiiOld = hashPhoneForIndex(normalizePhoneNumber('0812-3333-4444'));
    const hashNew = hashPhoneForIndex(normalizePhoneNumber('081255556666'));

    mockDb.docs.set('students/BFA-PHONE-01', {
      ...buildStudent({ id: 'BFA-PHONE-01', phone: '+62 812-1111-2222' }),
    });
    mockDb.docs.set('students/BFA-PHONE-01/private/pii', {
      phone: '0812-3333-4444',
    });
    mockDb.docs.set(`parentPhoneIndex/${hashRootOld}`, { studentIds: ['BFA-PHONE-01'] });
    mockDb.docs.set(`parentPhoneIndex/${hashPiiOld}`, { studentIds: ['BFA-PHONE-01', 'BFA-SIBLING-02'] });

    await service.updateStudentByAdmin('BFA-PHONE-01', { phone: '0812 5555 6666' }, 'admin.verified@bfahub.id');

    // Hash lama root yang sudah kosong WAJIB dihapus dari koleksi parentPhoneIndex (bukan dokumen yatim { studentIds: [] })
    assert.equal(mockDb.docs.has(`parentPhoneIndex/${hashRootOld}`), false, 'Dokumen index kosong wajib dihapus');

    // Hash lama pii yang masih memiliki saudara kandung BFA-SIBLING-02 hanya menghapus BFA-PHONE-01
    assert.deepEqual(await store.getStudentIdsByPhoneHash(hashPiiOld), ['BFA-SIBLING-02']);

    // Hash baru memuat BFA-PHONE-01
    assert.deepEqual(await store.getStudentIdsByPhoneHash(hashNew), ['BFA-PHONE-01']);

    // Varian format legacy mencakup spasi, strip, +62, 0062, 628, 08 (maks 10 untuk batas Firestore 'in')
    const variants = buildLegacyPhoneQueryVariants('+62 812-0000-0160');
    assert.ok(variants.length <= 10);
    assert.ok(variants.includes('081200000160'));
    assert.ok(variants.includes('6281200000160'));
    assert.ok(variants.includes('+6281200000160'));
    assert.ok(variants.includes('0812-0000-0160'));
    assert.ok(variants.includes('0812 0000 0160'));
  });

  // =========================================================================
  // 8. ADV-M-05: DIRECT CLIENT SDK WRITES ROUTED TO BACKEND
  // =========================================================================
  console.log('\n[8. ADV-M-05] Direct Client SDK Writes Routed via Trusted Backend:');

  await test('[EXPRESS/SUPERTEST INTEGRATION] ADV-M-05.1: /api/admin/students/:id/approve, /reject, dan /api/admin/reports/:id menegakkan RBAC Admin dan mencatat verifiedBy dari token', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(
      buildStudent({
        id: 'BFA-CAND-01',
        status: 'Non-Aktif',
        registrationStatus: 'MENUNGGU_VERIFIKASI',
      })
    );
    const service = new TrustedBackendService(store, 'legacy');
    const app = buildTestApp(store, service);

    // Coach ditolak 403 pada approve, reject, dan reports
    const coachApp = await request(app)
      .post('/api/admin/students/BFA-CAND-01/approve')
      .set('Authorization', 'Bearer coach-u11');
    assert.equal(coachApp.status, 403);

    const coachRep = await request(app)
      .post('/api/admin/reports/BFA-CAND-01')
      .set('Authorization', 'Bearer coach-u11')
      .send({ coachNote: 'Bypass Coach' });
    assert.equal(coachRep.status, 403);

    // Admin menyetujui pendaftaran -> status Aktif, registrationStatus DISETUJUI, verifiedBy dari token
    const adminApp = await request(app)
      .post('/api/admin/students/BFA-CAND-01/approve')
      .set('Authorization', 'Bearer admin');
    assert.equal(adminApp.status, 200);
    assert.equal(adminApp.body.student.status, 'Aktif');
    assert.equal(adminApp.body.student.registrationStatus, 'DISETUJUI');
    assert.equal(adminApp.body.student.verifiedBy, 'admin.verified@bfahub.id');

    // Admin menolak pendaftaran -> status Non-Aktif, registrationStatus DITOLAK
    const adminRej = await request(app)
      .post('/api/admin/students/BFA-CAND-01/reject')
      .set('Authorization', 'Bearer admin')
      .send({ reason: 'Dokumen belum lengkap' });
    assert.equal(adminRej.status, 200);
    assert.equal(adminRej.body.student.status, 'Non-Aktif');
    assert.equal(adminRej.body.student.registrationStatus, 'DITOLAK');
    assert.equal(adminRej.body.student.rejectionReason, 'Dokumen belum lengkap');
    assert.equal(adminRej.body.student.verifiedBy, 'admin.verified@bfahub.id');

    // Admin menyimpan E-Rapor
    const adminRep = await request(app)
      .post('/api/admin/reports/BFA-CAND-01')
      .set('Authorization', 'Bearer admin')
      .send({ coachNote: 'Perkembangan sangat baik' });
    assert.equal(adminRep.status, 200);
    const savedRep = await store.getStudentReport('BFA-CAND-01');
    assert.equal((savedRep as any)?.coachNote, 'Perkembangan sangat baik');
    assert.equal((savedRep as any)?.updatedBy, 'admin.verified@bfahub.id');
  });

  // =========================================================================
  // 9. ADV-L-01 & ADV-L-02: COACH OVERWRITE, USERID MATCH, PVR COLLISIONS
  // =========================================================================
  console.log('\n[9. ADV-L-01 & ADV-L-02] Coach Overwrite Protection, userId Match & PVR ID Collision Guard:');

  await test('[IN-MEMORY & FIRESTORE TX] ADV-L-02.1: Coach cocok melalui field userId maupun uid, tetapi ditolak 403 COACH_OVERWRITE_FORBIDDEN jika mencoba memodifikasi checkInTime atau notes pada presensi dengan status sama', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const today = getTodayWibDate();
    mockDb.docs.set('students/BFA-016', buildStudent({ id: 'BFA-016', classGroupId: 'U11' }));
    // Coach menggunakan field userId (tanpa field uid)
    await store.saveCoach({
      id: 'COACH-LEGACY-UID',
      userId: 'uid-coach-u11',
      name: 'Coach Legacy Field',
      role: 'Head Coach',
      classGroups: ['U11'],
      status: 'Aktif',
    } as any);

    const service = new TrustedBackendService(store, 'legacy');
    const firstRec = await service.recordAttendanceWithFeeTransaction(
      { studentId: 'BFA-016', date: today, status: 'HADIR', checkInTime: '15:30', notes: 'Catatan Awal' },
      { uid: 'uid-coach-u11', role: 'coach' }
    );
    assert.equal(firstRec.attendance.checkInTime, '15:30');

    // Coach mencoba menimpa checkInTime pada status yang sama ('HADIR') -> ditolak 403 COACH_OVERWRITE_FORBIDDEN
    await assert.rejects(
      () =>
        service.recordAttendanceWithFeeTransaction(
          { studentId: 'BFA-016', date: today, status: 'HADIR', checkInTime: '16:59' },
          { uid: 'uid-coach-u11', role: 'coach' }
        ),
      (err: any) => err?.statusCode === 403 && err?.code === 'COACH_OVERWRITE_FORBIDDEN'
    );

    // Coach mencoba menimpa notes pada status yang sama ('HADIR') -> ditolak 403 COACH_OVERWRITE_FORBIDDEN
    await assert.rejects(
      () =>
        service.recordAttendanceWithFeeTransaction(
          { studentId: 'BFA-016', date: today, status: 'HADIR', checkInTime: '15:30', notes: 'Catatan Manipulasi' },
          { uid: 'uid-coach-u11', role: 'coach' }
        ),
      (err: any) => err?.statusCode === 403 && err?.code === 'COACH_OVERWRITE_FORBIDDEN'
    );
  });

  await test('[FIRESTORE TRANSACTION] ADV-L-02.2: approvePaymentVerificationAtomic menolak invoiceIds yang bertabrakan setelah normalisasi safeInvId (INV-1.A vs INV-1_A) serta menolak invoiceId yang tidak ada di database (400 VALIDATION_ERROR)', async () => {
    const { store } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    // 1. Collision setelah normalisasi karakter non-alfanumerik: 'INV-1.A' vs 'INV-1_A'
    await store.savePaymentVerification({
      id: 'PVR-COLLIDE-1',
      referenceNumber: 'REF-COL',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      amount: 150000,
      paymentMethod: 'Transfer',
      invoiceIds: ['INV-1.A', 'INV-1_A'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-18T10:00:00Z',
    });

    await assert.rejects(
      () =>
        service.approvePaymentVerificationAtomic({
          requestId: 'PVR-COLLIDE-1',
          verifiedBy: 'admin.verified@bfahub.id',
        }),
      /VALIDATION_ERROR: Duplikasi atau benturan \(collision\) invoiceId terdeteksi/
    );

    // 2. Invoice tidak ditemukan di database -> 400 VALIDATION_ERROR
    await store.savePaymentVerification({
      id: 'PVR-MISSING-INV',
      referenceNumber: 'REF-MIS',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      amount: 150000,
      paymentMethod: 'Transfer',
      invoiceIds: ['INV-DOES-NOT-EXIST'],
      status: 'MENUNGGU_VERIFIKASI',
      submittedAt: '2026-11-18T10:00:00Z',
    });

    await assert.rejects(
      () =>
        service.approvePaymentVerificationAtomic({
          requestId: 'PVR-MISSING-INV',
          verifiedBy: 'admin.verified@bfahub.id',
        }),
      /VALIDATION_ERROR: Tagihan INV-DOES-NOT-EXIST pada permintaan verifikasi tidak ditemukan/
    );
  });

  // =========================================================================
  // 10. PHASE 3B.6.8 TARGETED DEFENSE-IN-DEPTH REMEDIATION (NEW-ADV-L-01 .. L-04)
  // =========================================================================
  console.log('\n[10. PHASE 3B.6.8] Targeted Defense-in-Depth Remediation (NEW-ADV-L-01 .. NEW-ADV-L-04):');

  await test('[EXPRESS/SUPERTEST & UNIT] NEW-ADV-L-01: Login berhasil me-reset akumulator gagal spesifik (phone+studentId), menjaga IP/phone bucket lain, mengunci brute-force, pulih setelah cooldown, dan membuktikan isolasi multi-instance', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(
      buildStudent({
        id: 'BFA-016',
        name: 'Atlet BFA 016',
        hasCustomPassword: true,
      })
    );
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('CorrectParentPass2026!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    // Saudara kandung di nomor WA yang sama untuk menguji bahwa recordSuccess pada BFA-016 tidak menghapus kegagalan brute-force terhadap BFA-017
    await store.saveStudent(
      buildStudent({
        id: 'BFA-017',
        name: 'Adik BFA 017',
        hasCustomPassword: true,
      })
    );
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-017', {
      passwordHash: await hashPasswordAsync('SiblingSecretPass2026!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    const origAuth = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = (params) =>
      origAuth({ ...params, customTokenSigner: async ({ uid }) => `parent-jwt-${uid}` });

    const limiterA = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 10,
    });
    const appA = buildTestApp(store, service, limiterA);

    // 1. Dua percobaan password salah (2/3 dari batas maxIdentityAttempts = 3) -> 401 INVALID_CREDENTIALS seragam
    for (let i = 1; i <= 2; i++) {
      const badRes = await request(appA)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: 'BFA-016', password: `WrongPass-${i}` });
      assert.equal(badRes.status, 401);
      assert.equal(badRes.body.error?.code, 'INVALID_CREDENTIALS');
      assert.equal(badRes.body.error?.message, UNIFORM_PARENT_AUTH_ERROR_MESSAGE);
    }

    // 2. Percobaan ke-3: Parent memasukkan password yang BENAR -> 200 OK & recordSuccess membersihkan counter gagal BFA-016!
    const okRes = await request(appA)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CorrectParentPass2026!' });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.success, true);

    // 3. Karena counter gagal BFA-016 telah di-reset oleh login berhasil, Parent tidak terkunci pada login berikutnya maupun setelah 2 salah ketik lagi
    const badAfterReset1 = await request(appA)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'TypoAfterReset1' });
    assert.equal(badAfterReset1.status, 401);

    const okAfterTypo = await request(appA)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CorrectParentPass2026!' });
    assert.equal(okAfterTypo.status, 200);

    // 4. Penyerang tidak dapat memanfaatkan reset BFA-016 untuk mereset kuota IP atau percobaan gagal terhadap akun lain (BFA-017)
    // serta serangan 3x password salah berturut-turut dengan rotasi IP akan mengunci akun BFA-017 (429 RATE_LIMITED)
    const baseTime = 1_700_000_000_000;
    for (let i = 1; i <= 3; i++) {
      const check = limiterA.checkAndConsume({
        sourceIp: `203.0.113.${50 + i}`,
        phone: '081200000160',
        studentId: 'BFA-017',
        now: baseTime + i * 100,
      });
      assert.equal(check.allowed, true);
    }

    // Percobaan ke-4 dari IP baru terhadap BFA-017 terkunci 429 IDENTITY_LIMIT
    const lockedCheck = limiterA.checkAndConsume({
      sourceIp: '198.51.100.200',
      phone: '081200000160',
      studentId: 'BFA-017',
      now: baseTime + 500,
    });
    assert.equal(lockedCheck.allowed, false);
    assert.equal(lockedCheck.reason, 'IDENTITY_LIMIT');

    // 5. Pemulihan otomatis setelah cooldown (baseTime + windowMs + 1000) -> tidak terkunci permanen!
    const recoveredCheck = limiterA.checkAndConsume({
      sourceIp: '198.51.100.200',
      phone: '081200000160',
      studentId: 'BFA-017',
      now: baseTime + 60_000 + 1000,
    });
    assert.equal(recoveredCheck.allowed, true, 'Akun wajib pulih setelah durasi cooldown windowMs selesai');

    // 6. Dua instance dengan state in-memory terpisah (mendokumentasikan perilaku multi-instance ketika belum ada shared store)
    const limiterInstance1 = new SlidingWindowLoginRateLimiter({ windowMs: 60_000, maxIdentityAttempts: 2, maxIpAttempts: 10 });
    const limiterInstance2 = new SlidingWindowLoginRateLimiter({ windowMs: 60_000, maxIdentityAttempts: 2, maxIpAttempts: 10 });
    limiterInstance1.checkAndConsume({ sourceIp: '1.1.1.1', phone: '081200000160', studentId: 'BFA-016', now: baseTime });
    limiterInstance1.checkAndConsume({ sourceIp: '1.1.1.2', phone: '081200000160', studentId: 'BFA-016', now: baseTime + 10 });
    assert.equal(
      limiterInstance1.checkAndConsume({ sourceIp: '1.1.1.3', phone: '081200000160', studentId: 'BFA-016', now: baseTime + 20 }).allowed,
      false,
      'Instance 1 wajib mengunci setelah 2 percobaan gagal'
    );
    assert.equal(
      limiterInstance2.checkAndConsume({ sourceIp: '1.1.1.3', phone: '081200000160', studentId: 'BFA-016', now: baseTime + 20 }).allowed,
      true,
      'Instance 2 memiliki state in-memory independen (status distributed store tetap OPEN)'
    );
  });

  await test('[FIRESTORE TRANSACTION] NEW-ADV-L-02: cancelInvoicePaymentAtomicTransaction bekerja akurat pada tagihan dengan >20 pembayaran cicilan parsial (25 cicilan) tanpa terpotong limit 20 dokumen', async () => {
    const { store } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    const totalInstallments = 25;
    const installmentAmount = 10000;
    const totalAmount = totalInstallments * installmentAmount; // Rp 250.000

    await store.saveInvoice({
      id: 'INV-25-CICILAN',
      studentId: 'BFA-016',
      studentName: 'Atlet BFA 016',
      classGroupId: 'U11',
      type: 'Turnamen',
      period: 'November 2026',
      amount: totalAmount,
      paidAmount: 0,
      remainingAmount: totalAmount,
      status: 'BELUM BAYAR',
      dueDate: '2026-11-30',
      createdAt: '2026-11-01',
    });

    for (let i = 1; i <= totalInstallments; i++) {
      const pid = `PAY-CICIL-${String(i).padStart(2, '0')}`;
      await service.processInvoicePaymentAtomic({
        paymentId: pid,
        invoiceId: 'INV-25-CICILAN',
        amount: installmentAmount,
        paymentMethod: 'Transfer Bank',
        paymentDate: '2026-11-10',
        staffName: 'admin.verified@bfahub.id',
        transactionId: `TRX-CICIL-${String(i).padStart(2, '0')}`,
      });
    }

    // Tambahkan juga mutasi kas dengan ID custom yang terhubung via field paymentId pada cicilan ke-23
    await store.saveCashMutation({
      id: 'CUSTOM_MUT_FOR_23',
      date: '2026-11-10',
      type: 'Pemasukan',
      category: 'SPP / Tagihan',
      amount: installmentAmount,
      note: 'Mutasi Tambahan Cicilan 23',
      method: 'Transfer Bank',
      staff: 'admin.verified@bfahub.id',
      paymentId: 'PAY-CICIL-23',
      invoiceId: 'INV-25-CICILAN',
    });

    const invBefore = await store.getInvoice('INV-25-CICILAN');
    assert.equal(invBefore?.status, 'LUNAS');
    assert.equal(invBefore?.paidAmount, 250000);
    assert.equal(invBefore?.payments?.length, 25);

    // Batalkan cicilan ke-23 (berada di atas indeks ke-20) menggunakan transactionId untuk menguji fallback query >20 dokumen
    const cancel23 = await service.cancelInvoicePaymentAtomic({
      invoiceId: 'INV-25-CICILAN',
      paymentId: 'TRX-CICIL-23',
      staffName: 'admin.verified@bfahub.id',
      reason: 'Koreksi Cicilan Ke-23',
    });

    assert.equal(cancel23.success, true);
    assert.equal(cancel23.cancelledPaymentId, 'PAY-CICIL-23');
    assert.equal(cancel23.cancelledAmount, 10000);
    assert.equal(cancel23.newPaidAmount, 240000);
    assert.equal(cancel23.newRemainingAmount, 10000);
    assert.equal(cancel23.newStatus, 'SEBAGIAN');

    // Pastikan PAY-CICIL-23, MUT_PAY-CICIL-23, dan CUSTOM_MUT_FOR_23 telah terhapus
    assert.equal(await store.getInvoicePayment('PAY-CICIL-23'), null);
    assert.equal(await store.getCashMutation('MUT_PAY-CICIL-23'), null);
    assert.equal(await store.getCashMutation('CUSTOM_MUT_FOR_23'), null);

    // Pastikan ke-24 cicilan lainnya beserta ke-24 mutasi kasnya tetap 100% utuh!
    for (let i = 1; i <= totalInstallments; i++) {
      if (i === 23) continue;
      const pid = `PAY-CICIL-${String(i).padStart(2, '0')}`;
      const payDoc = await store.getInvoicePayment(pid);
      const mutDoc = await store.getCashMutation(`MUT_${pid}`);
      assert.ok(payDoc, `${pid} wajib tetap utuh`);
      assert.ok(mutDoc, `MUT_${pid} wajib tetap utuh`);
    }
  });

  await test('[FIRESTORE TRANSACTION & CONCURRENCY RETRY] NEW-ADV-L-03: Dua Admin mengubah field berbeda secara bersamaan pada updateStudentProfileAtomic (dengan retry konflik transaksi) mempertahankan kedua perubahan, hasCustomPassword, dan parentPhoneIndex', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    const initialPhone = '081211110000';
    const initialHash = hashPhoneForIndex(normalizePhoneNumber(initialPhone));
    mockDb.docs.set('students/BFA-CONC-01', {
      ...buildStudent({
        id: 'BFA-CONC-01',
        name: 'Atlet Konkuren',
        nickname: 'Awal',
        classGroupId: 'U11',
        jerseyNumber: 10,
        position: 'Flank',
        phone: initialPhone,
        customPassword: 'ConcurrentLegacyPass2026!',
        hasCustomPassword: true,
      }),
    });
    mockDb.docs.set(`parentPhoneIndex/${initialHash}`, { studentIds: ['BFA-CONC-01'] });

    // Simulasikan Admin B berkomit tepat setelah Admin A melakukan transaction.get(studentRef) pertama kali,
    // sehingga transaksi Admin A mendeteksi perubahan versi dokumen, melakukan retry otomatis, dan melakukan merge di atas data terbaru Admin B!
    let adminBPromise: Promise<Student> | null = null;
    mockDb.onAfterFirstTransactionRead = async () => {
      adminBPromise = service.updateStudentByAdmin(
        'BFA-CONC-01',
        {
          classGroupId: 'U15',
          nickname: 'El Capitan',
          phone: '081299990000',
        },
        'admin.b@bfahub.id'
      );
      await adminBPromise;
    };

    const resAdminA = await service.updateStudentByAdmin(
      'BFA-CONC-01',
      {
        jerseyNumber: 88,
        position: 'Pivot',
      },
      'admin.a@bfahub.id'
    );
    const resAdminB = await adminBPromise!;

    assert.ok(mockDb.retryCount >= 1, 'Transaksi Admin A wajib mendeteksi konflik versi dan melakukan retry secara aman');
    assert.equal(resAdminB.classGroupId, 'U15');
    assert.equal(resAdminA.jerseyNumber, 88);
    assert.equal(resAdminA.position, 'Pivot');
    assert.equal(resAdminA.classGroupId, 'U15', 'Hasil akhir Admin A setelah retry wajib memuat classGroupId U15 dari Admin B');
    assert.equal(resAdminA.nickname, 'El Capitan', 'Hasil akhir Admin A setelah retry wajib memuat nickname dari Admin B');

    const finalRoot = await store.getStudent('BFA-CONC-01');
    assert.equal(finalRoot?.jerseyNumber, 88, 'Perubahan Admin A (jerseyNumber) wajib tersimpan');
    assert.equal(finalRoot?.position, 'Pivot', 'Perubahan Admin A (position) wajib tersimpan');
    assert.equal(finalRoot?.classGroupId, 'U15', 'Perubahan Admin B (classGroupId) wajib tersimpan');
    assert.equal(finalRoot?.nickname, 'El Capitan', 'Perubahan Admin B (nickname) wajib tersimpan');
    assert.equal(finalRoot?.hasCustomPassword, true, 'hasCustomPassword wajib tetap true');
    assert.equal((finalRoot as any)?.customPassword, undefined, 'customPassword plaintext di root wajib telah dimigrasikan');

    const finalSec = await store.getStudentSecurity('BFA-CONC-01');
    assert.ok(finalSec && isPasswordHash(finalSec.passwordHash), 'Hash scrypt wajib utuh di /private/security');
    assert.equal(await verifyPasswordHashAsync('ConcurrentLegacyPass2026!', finalSec!.passwordHash!), true);

    const finalPii = await store.getStudentPii('BFA-CONC-01');
    assert.equal(finalPii?.phone, '081299990000', 'Nomor WA baru dari Admin B wajib tersimpan di /private/pii');

    const newHash = hashPhoneForIndex(normalizePhoneNumber('081299990000'));
    assert.equal(mockDb.docs.has(`parentPhoneIndex/${initialHash}`), false, 'Index nomor WA lama wajib bersih');
    assert.deepEqual(await store.getStudentIdsByPhoneHash(newHash), ['BFA-CONC-01'], 'Index nomor WA baru wajib sinkron');
  });

  await test('[FIRESTORE TRANSACTION & CONCURRENCY RETRY] AUDIT-3B69-M-02 (Admin B): Retry update profil siswa legacy oleh Admin A TIDAK menimpa hash password baru yang ditetapkan Admin B', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    const initialPhone = '081233330001';
    const initialHash = hashPhoneForIndex(normalizePhoneNumber(initialPhone));
    mockDb.docs.set('students/BFA-CONC-SEC-01', {
      ...buildStudent({
        id: 'BFA-CONC-SEC-01',
        name: 'Atlet Legacy Race Admin',
        nickname: 'LegacyA',
        classGroupId: 'U12',
        jerseyNumber: 9,
        position: 'Flank',
        phone: initialPhone,
        customPassword: 'OldLegacyPassword123!',
        hasCustomPassword: true,
      }),
    });
    mockDb.docs.set(`parentPhoneIndex/${initialHash}`, { studentIds: ['BFA-CONC-SEC-01'] });

    // Admin A memulai update profil non-password (pre-hash OldLegacyPassword123! ke params.securityDoc).
    // Tepat setelah transaction.get pertama Admin A, Admin B mengganti password ke password baru.
    mockDb.onAfterFirstTransactionRead = async () => {
      await service.setStudentCustomPasswordByAdmin(
        'BFA-CONC-SEC-01',
        'BrandNewAdminPass2026!',
        'admin.b@bfahub.id'
      );
    };

    const resAdminA = await service.updateStudentByAdmin(
      'BFA-CONC-SEC-01',
      {
        jerseyNumber: 77,
        position: 'Anchor',
      },
      'admin.a@bfahub.id'
    );

    assert.ok(mockDb.retryCount >= 1, 'Transaksi Admin A wajib mengalami konflik versi dan melakukan retry');
    assert.equal(resAdminA.jerseyNumber, 77);
    assert.equal(resAdminA.position, 'Anchor');

    const finalRoot = await store.getStudent('BFA-CONC-SEC-01');
    assert.equal(finalRoot?.jerseyNumber, 77, 'Perubahan profil Admin A tetap tersimpan');
    assert.equal(finalRoot?.position, 'Anchor', 'Perubahan posisi Admin A tetap tersimpan');
    assert.equal(finalRoot?.hasCustomPassword, true, 'hasCustomPassword wajib tetap true');
    assert.equal((finalRoot as any)?.customPassword, undefined, 'customPassword legacy di root wajib dihapus');

    const finalSec = await store.getStudentSecurity('BFA-CONC-SEC-01');
    assert.ok(finalSec && isPasswordHash(finalSec.passwordHash), 'Hash password di /private/security wajib valid');
    assert.equal(
      await verifyPasswordHashAsync('BrandNewAdminPass2026!', finalSec!.passwordHash!),
      true,
      'Hash password baru dari Admin B wajib tetap tersimpan setelah retry Admin A'
    );
    assert.equal(
      await verifyPasswordHashAsync('OldLegacyPassword123!', finalSec!.passwordHash!),
      false,
      'Hash password legacy lama TIDAK BOLEH menimpa hash password baru'
    );
    assert.equal(
      finalSec?.updatedBy,
      'admin.b@bfahub.id',
      'Metadata updatedBy milik Admin B pada /private/security tidak boleh tertimpa oleh Admin A'
    );
  });

  await test('[FIRESTORE TRANSACTION & CONCURRENCY RETRY] AUDIT-3B69-M-02 (Parent): Retry update profil siswa legacy oleh Admin A TIDAK menimpa hash password baru hasil ganti sandi Parent', async () => {
    const { store, mockDb } = createRealFirestoreBackendStoreWithMockDb();
    const service = new TrustedBackendService(store, 'legacy');

    const initialPhone = '081233330002';
    const initialHash = hashPhoneForIndex(normalizePhoneNumber(initialPhone));
    mockDb.docs.set('students/BFA-CONC-SEC-02', {
      ...buildStudent({
        id: 'BFA-CONC-SEC-02',
        name: 'Atlet Legacy Race Parent',
        nickname: 'LegacyP',
        classGroupId: 'U13',
        jerseyNumber: 11,
        position: 'Pivot',
        phone: initialPhone,
        customPassword: 'OldLegacyParentPass123!',
        hasCustomPassword: true,
      }),
    });
    mockDb.docs.set(`parentPhoneIndex/${initialHash}`, { studentIds: ['BFA-CONC-SEC-02'] });

    // Admin A memulai update profil siswa legacy (membawa stale params.securityDoc untuk OldLegacyParentPass123!).
    // Tepat setelah transaction.get pertama Admin A, akun termigrasi dan Parent langsung mengganti password via changeStudentPasswordByParent.
    mockDb.onAfterFirstTransactionRead = async () => {
      await service.setStudentCustomPasswordByAdmin(
        'BFA-CONC-SEC-02',
        'OldLegacyParentPass123!',
        'admin.migrator@bfahub.id'
      );
      await service.changeStudentPasswordByParent(
        'BFA-CONC-SEC-02',
        'OldLegacyParentPass123!',
        'ParentBrandNewPass2026!'
      );
    };

    const resAdminA = await service.updateStudentByAdmin(
      'BFA-CONC-SEC-02',
      {
        nickname: 'Sang Kapten',
      },
      'admin.a@bfahub.id'
    );

    assert.ok(mockDb.retryCount >= 1, 'Transaksi Admin A wajib mengalami konflik versi dan melakukan retry');
    assert.equal(resAdminA.nickname, 'Sang Kapten');

    const finalRoot = await store.getStudent('BFA-CONC-SEC-02');
    assert.equal(finalRoot?.nickname, 'Sang Kapten', 'Perubahan nickname Admin A wajib tetap tersimpan');
    assert.equal(finalRoot?.hasCustomPassword, true, 'hasCustomPassword wajib tetap true');
    assert.equal((finalRoot as any)?.customPassword, undefined, 'customPassword legacy di root wajib dihapus');

    const finalSec = await store.getStudentSecurity('BFA-CONC-SEC-02');
    assert.ok(finalSec && isPasswordHash(finalSec.passwordHash), 'Hash password di /private/security wajib valid');
    assert.equal(
      await verifyPasswordHashAsync('ParentBrandNewPass2026!', finalSec!.passwordHash!),
      true,
      'Hash password baru dari Parent wajib tetap tersimpan setelah retry Admin A'
    );
    assert.equal(
      await verifyPasswordHashAsync('OldLegacyParentPass123!', finalSec!.passwordHash!),
      false,
      'Hash password legacy lama TIDAK BOLEH menimpa hash password baru Parent'
    );
    assert.equal(
      finalSec?.updatedBy,
      'Parent (BFA-CONC-SEC-02)',
      'Metadata updatedBy milik Parent pada /private/security tidak boleh tertimpa oleh Admin A'
    );
  });

  await test('[STATIC RULES PARITY] NEW-ADV-L-04: firestore.rules dan firestore.staging.rules melarang mutasi hasCustomPassword melalui Client SDK pada /students/{studentId} secara identik', () => {
    const prodRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const stagingRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.staging.rules'), 'utf8');

    for (const [label, content] of [
      ['firestore.rules', prodRules],
      ['firestore.staging.rules', stagingRules],
    ]) {
      const studentsBlock = content.match(/match \/students\/\{studentId\}\s*\{([\s\S]*?)match \/private\/\{docId\}/);
      assert.ok(studentsBlock, `${label}: blok match /students/{studentId} wajib ada`);
      const norm = studentsBlock[1].replace(/\s+/g, ' ');
      assert.ok(norm.includes('allow create: if false;'), `${label}: create wajib false`);
      assert.ok(norm.includes('allow delete: if false;'), `${label}: delete wajib false`);
      assert.ok(
        norm.includes("'customPassword'") &&
          norm.includes("'hasCustomPassword'") &&
          norm.includes("'phone'") &&
          norm.includes("'birthPlace'") &&
          norm.includes("'birthDate'") &&
          norm.includes("'documents'"),
        `${label}: allow update wajib memblokir customPassword, hasCustomPassword, phone, birthPlace, birthDate, dan documents`
      );
      assert.ok(!norm.includes('isCoach()'), `${label}: Coach tidak boleh memiliki akses baca/tulis pada /students/{studentId}`);
    }
  });

  // =========================================================================
  // 11. PHASE 3B.7.0 TASK B — AUDIT-3B69-M-01 RATE LIMITER & PARENT AUTH HARDENING
  // =========================================================================
  console.log('\n[11. PHASE 3B.7.0 TASK B] AUDIT-3B69-M-01 Rate Limiter & Parent Auth Remediation:');

  await test('[UNIT & EXPRESS] AUDIT-3B69-M-01.1: recordSuccess() TIDAK dapat menghapus lockout aktif; burst konkuren pada /auth/login-parent tidak membypass limit; kegagalan limiter fail-closed 503', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Atlet BFA 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('CorrectParentPass2026!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    const origAuth = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = (params) =>
      origAuth({ ...params, customTokenSigner: async ({ uid }) => `parent-jwt-${uid}` });

    // 1. Trigger lockout via 3 failed logins on HTTP endpoint
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const app = buildTestApp(store, service, limiter);

    for (let i = 1; i <= 3; i++) {
      const r = await request(app)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: 'BFA-016', password: `Wrong-${i}` });
      assert.equal(r.status, 401);
    }

    // Attempt direct recordSuccess() while lockout is active -> MUST return false & keep lockout active!
    const unlocked = limiter.recordSuccess({
      sourceIp: '127.0.0.1',
      phone: '081200000160',
      studentId: 'BFA-016',
    });
    assert.equal(unlocked, false, 'recordSuccess() tidak boleh membuka lockout yang sedang aktif');

    // Even with the CORRECT password, locked account MUST still receive 429 RATE_LIMITED
    const lockedRes = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CorrectParentPass2026!' });
    assert.equal(lockedRes.status, 429);
    assert.equal(lockedRes.body.error?.code, 'RATE_LIMITED');
    assert.ok(Number(lockedRes.headers['retry-after']) >= 1);

    // 2. Concurrent burst (6 parallel requests when maxIdentityAttempts = 3) -> at most 3 allowed into auth, >=3 rejected 429
    const burstLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const burstApp = buildTestApp(store, service, burstLimiter);
    const burstResponses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        request(burstApp)
          .post('/api/auth/login-parent')
          .send({ phone: '081200000160', studentId: 'BFA-016', password: `BurstWrong-${i}` })
      )
    );
    const count401 = burstResponses.filter((r) => r.status === 401).length;
    const count429 = burstResponses.filter((r) => r.status === 429).length;
    assert.equal(count401, 3, 'Hanya maksimal 3 request konkuren yang boleh melewati limiter');
    assert.equal(count429, 3, '3 request konkuren berlebih wajib ditolak 429 tanpa bypass');

    // 3. Limiter store failure -> MUST fail-closed 503 RATE_LIMITER_UNAVAILABLE without executing auth
    let authCallsOnFailure = 0;
    const spyService = new TrustedBackendService(store, 'legacy');
    spyService.authenticateParentAndIssueToken = async () => {
      authCallsOnFailure++;
      return { success: true, status: 'AUTHENTICATED', token: 'should-never-happen' };
    };
    const brokenLimiter = new SlidingWindowLoginRateLimiter();
    brokenLimiter.checkAndConsume = () => {
      throw new Error('SIMULATED_RATE_LIMIT_STORE_FAILURE');
    };
    const brokenApp = buildTestApp(store, spyService, brokenLimiter);
    const failClosedRes = await request(brokenApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CorrectParentPass2026!' });
    assert.equal(failClosedRes.status, 503);
    assert.equal(failClosedRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.equal(authCallsOnFailure, 0, 'Login tidak boleh dieksekusi saat limiter mengalami kegagalan');
  });

  await test('[EXPRESS/SUPERTEST] AUDIT-3B69-M-01.2: POST /api/parent/students/:studentId/password menerapkan rate limit 429 per-IP & per-identitas hash, kebal rotasi IP/X-Forwarded-For, menjaga isolasi saudara & antar-parent, dan fail-closed 503', async () => {
    const store = new InMemoryBackendStore();
    const initialHash016 = await hashPasswordAsync('CurrentPass016!');
    const initialHash017 = await hashPasswordAsync('CurrentPass017!');
    const initialHash999 = await hashPasswordAsync('CurrentPass999!');

    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', { passwordHash: initialHash016, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-017', { passwordHash: initialHash017, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-999', name: 'Siswa Lain 999', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-999', { phone: '081299998888' });
    await store.saveStudentSecurity('BFA-999', { passwordHash: initialHash999, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-999', null, '081299998888');

    const service = new TrustedBackendService(store, 'legacy');
    let passwordServiceCalls = 0;
    const origChange = service.changeStudentPasswordByParent.bind(service);
    service.changeStudentPasswordByParent = async (sid, cur, next) => {
      passwordServiceCalls++;
      return await origChange(sid, cur, next);
    };

    const pwLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 10,
    });
    const app = buildTestApp(store, service, undefined, { parentPasswordRateLimiter: pwLimiter });

    // 1. 3 wrong currentPassword attempts with rotating X-Forwarded-For -> 401 INVALID_CREDENTIALS
    for (let i = 1; i <= 3; i++) {
      const r = await request(app)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', 'Bearer parent-016')
        .set('X-Forwarded-For', `198.51.100.${i}`)
        .send({ currentPassword: `WrongCur-${i}`, newPassword: 'NewStrongPassword2026!' });
      assert.equal(r.status, 401);
      assert.equal(r.body.error?.code, 'INVALID_CREDENTIALS');
    }
    assert.equal(passwordServiceCalls, 3);

    // 2. 4th attempt (even with CORRECT currentPassword & rotated X-Forwarded-For) -> 429 RATE_LIMITED, service NOT called, password unchanged!
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const blockedRes = await request(app)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '203.0.113.200')
        .set('X-Forwarded-For', '203.0.113.201')
        .send({ currentPassword: 'CurrentPass016!', newPassword: 'ShouldNotApply2026!' });
      assert.equal(blockedRes.status, 429, 'Identitas sama wajib tetap terkena 429 meski IP berubah');
      assert.equal(blockedRes.body.error?.code, 'RATE_LIMITED');
      assert.ok(Number(blockedRes.headers['retry-after']) >= 1);
      assert.equal(passwordServiceCalls, 3, 'Request yang ditolak 429 TIDAK BOLEH menjalankan changeStudentPasswordByParent');
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }

    // Verify BFA-016 password hash is still the original password
    const sec016 = await store.getStudentSecurity('BFA-016');
    assert.equal(await verifyPasswordHashAsync('CurrentPass016!', sec016!.passwordHash!), true);
    assert.equal(await verifyPasswordHashAsync('ShouldNotApply2026!', sec016!.passwordHash!), false);

    // 3. Sibling BFA-017 on SAME parent token MUST NOT be locked out and can legitimately change password
    const siblingOk = await request(app)
      .post('/api/parent/students/BFA-017/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass017!', newPassword: 'SiblingNewPass2026!' });
    assert.equal(siblingOk.status, 200, 'Akun saudara BFA-017 tidak boleh ikut terkunci akibat lockout BFA-016');
    assert.equal(siblingOk.body.success, true);
    const sec017 = await store.getStudentSecurity('BFA-017');
    assert.equal(await verifyPasswordHashAsync('SiblingNewPass2026!', sec017!.passwordHash!), true);

    // 4. Different parent (parent-999) on SAME IP MUST NOT be locked out by parent-016's identity limit
    const otherParentOk = await request(app)
      .post('/api/parent/students/BFA-999/password')
      .set('Authorization', 'Bearer parent-999')
      .send({ currentPassword: 'CurrentPass999!', newPassword: 'OtherParentPass2026!' });
    assert.equal(otherParentOk.status, 200);
    assert.equal(otherParentOk.body.success, true);

    // 5. Privacy check: ZERO raw WhatsApp numbers or studentIds in pwLimiter keys
    for (const k of pwLimiter.buckets.keys()) {
      assert.equal(k.includes('081200000160'), false);
      assert.equal(k.includes('081299998888'), false);
      assert.equal(k.includes('BFA-016'), false);
      assert.match(k, /^[a-f0-9]{32}$/);
    }

    // 6. Limiter failure -> fail-closed 503 RATE_LIMITER_UNAVAILABLE without changing password
    const callsBeforeFail = passwordServiceCalls;
    const failingPwLimiter = new SlidingWindowLoginRateLimiter();
    failingPwLimiter.checkAndConsume = () => {
      throw new Error('PASSWORD_LIMITER_BACKEND_DOWN');
    };
    const failingApp = buildTestApp(store, service, undefined, { parentPasswordRateLimiter: failingPwLimiter });
    const failRes = await request(failingApp)
      .post('/api/parent/students/BFA-017/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'SiblingNewPass2026!', newPassword: 'BlockedByFailClosed2026!' });
    assert.equal(failRes.status, 503);
    assert.equal(failRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.equal(passwordServiceCalls, callsBeforeFail, 'Kegagalan limiter wajib mencegah eksekusi perubahan sandi');
  });

  await test('[EXPRESS/SUPERTEST] AUDIT-3B69-M-01.3: POST /api/parent/switch-student menerapkan rate limit 429 per-IP & per-identitas hash, kebal rotasi IP, menjaga isolasi saudara/parent & mekanisme switch, serta fail-closed 503', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-999', name: 'Siswa Lain 999', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-999', { phone: '081299998888' });
    await store.syncParentPhoneIndex('BFA-999', null, '081299998888');

    const service = new TrustedBackendService(store, 'legacy');
    let switchCalls = 0;
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = async (params) => {
      switchCalls++;
      return await origSwitch({
        ...params,
        customTokenSigner: async ({ uid, claims }) => `switched-jwt-${uid}-${claims.studentId}`,
      });
    };

    const switchLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 12,
    });
    const app = buildTestApp(store, service, undefined, { parentSwitchRateLimiter: switchLimiter });

    // 1. 3 legitimate switches to BFA-017 succeed (preserving sibling switching mechanism)
    for (let i = 1; i <= 3; i++) {
      const ok = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('X-Forwarded-For', `203.0.113.${i}`)
        .send({ studentId: 'BFA-017' });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.success, true);
      assert.equal(ok.body.user?.studentId, 'BFA-017');
    }
    assert.equal(switchCalls, 3);

    // 2. 4th switch to BFA-017 even from a different IP -> 429 RATE_LIMITED, service NOT called!
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const blocked = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.77')
        .send({ studentId: 'BFA-017' });
      assert.equal(blocked.status, 429, 'Switch-student ke identitas sama wajib terkena 429 meski IP berubah');
      assert.equal(blocked.body.error?.code, 'RATE_LIMITED');
      assert.ok(Number(blocked.headers['retry-after']) >= 1);
      assert.equal(switchCalls, 3, 'Request yang ditolak 429 TIDAK BOLEH menjalankan switchParentStudentAndIssueToken');
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }

    // 3. Switching to sibling BFA-016 on SAME parent token remains allowed (sibling isolation)
    const siblingSwitchOk = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-016' });
    assert.equal(siblingSwitchOk.status, 200, 'Lockout switch pada BFA-017 tidak boleh mengunci BFA-016');
    assert.equal(siblingSwitchOk.body.user?.studentId, 'BFA-016');

    // 4. Different parent (parent-999) remains allowed & isolated
    const otherParentSwitchOk = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-999')
      .send({ studentId: 'BFA-999' });
    assert.equal(otherParentSwitchOk.status, 200);
    assert.equal(otherParentSwitchOk.body.user?.studentId, 'BFA-999');

    // 5. Privacy check: ZERO raw WhatsApp numbers in switchLimiter keys
    for (const k of switchLimiter.buckets.keys()) {
      assert.equal(k.includes('081200000160'), false);
      assert.equal(k.includes('081299998888'), false);
      assert.equal(k.includes('BFA-017'), false);
      assert.match(k, /^[a-f0-9]{32}$/);
    }

    // 6. Limiter store failure -> fail-closed 503 RATE_LIMITER_UNAVAILABLE without executing switch
    const callsBeforeFail = switchCalls;
    const failingSwitchLimiter = new SlidingWindowLoginRateLimiter();
    failingSwitchLimiter.checkAndConsume = () => {
      throw new Error('SWITCH_LIMITER_BACKEND_DOWN');
    };
    const failingApp = buildTestApp(store, service, undefined, { parentSwitchRateLimiter: failingSwitchLimiter });
    const failRes = await request(failingApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-016' });
    assert.equal(failRes.status, 503);
    assert.equal(failRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.equal(switchCalls, callsBeforeFail, 'Kegagalan limiter wajib mencegah eksekusi switch-student');
  });

  // =========================================================================
  // 12. PHASE 3B.7.1 TASK C — VERIFY-B-M-01 CANONICAL STUDENT ID RATE-LIMIT KEY
  // =========================================================================
  console.log('\n[12. PHASE 3B.7.1 TASK C] VERIFY-B-M-01 Canonical Student ID Rate-Limit Key:');

  await test('[EXPRESS/SUPERTEST] VERIFY-B-M-01.1: POST /api/auth/login-parent menyatukan seluruh variasi format Student ID ekuivalen ke 1 bucket, memblokir bypass lintas format dengan 429 + Retry-After, menjaga isolasi & menolak input invalid tanpa bypass', async () => {
    const store = new InMemoryBackendStore();
    const passHash016 = await hashPasswordAsync('CorrectPass016!');
    const passHash017 = await hashPasswordAsync('CorrectPass017!');
    const passHash999 = await hashPasswordAsync('CorrectPass999!');

    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', { passwordHash: passHash016, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-017', { passwordHash: passHash017, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-999', name: 'Parent Lain 999', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-999', { phone: '081299998888' });
    await store.saveStudentSecurity('BFA-999', { passwordHash: passHash999, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-999', null, '081299998888');

    const service = new TrustedBackendService(store, 'legacy');
    let authCalls = 0;
    const origAuth = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = async (params) => {
      authCalls++;
      return await origAuth({
        ...params,
        customTokenSigner: async ({ uid, claims }) => `parent-jwt-${uid}-${claims.studentId}`,
      });
    };

    // maxIdentityAttempts = 3 (groupLimit = 6, maxIpAttempts = 30)
    const loginLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 30,
    });
    const app = buildTestApp(store, service, loginLimiter);

    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      // 1. 3 percobaan gagal lintas format ekuivalen & IP berbeda ("BFA-016", "016", "16")
      const initialVariants = ['BFA-016', '016', '16'];
      for (let i = 0; i < initialVariants.length; i++) {
        const res = await request(app)
          .post('/api/auth/login-parent')
          .set('x-vercel-forwarded-for', `203.0.113.${10 + i}`)
          .send({ phone: '081200000160', studentId: initialVariants[i], password: `WrongPass-${i}` });
        assert.equal(res.status, 401);
        assert.equal(res.body.error?.code, 'INVALID_CREDENTIALS');
      }
      assert.equal(authCalls, 3);
      assert.equal(
        loginLimiter.getIdentityBucketSize(),
        2,
        '3 format ekuivalen wajib menghasilkan tepat 1 identityKey + 1 groupKey (total 2)'
      );

      // 2. Percobaan ke-4..7 memakai varian ekuivalen lain ("0016", "BFA 16", "BFA_16", "BFA016")
      //    bahkan dengan password BENAR & IP baru -> WAJIB 429 RATE_LIMITED dan authCalls tetap 3!
      for (let i = 0; i < 4; i++) {
        const bypassVariant = ['0016', 'BFA 16', 'BFA_16', 'BFA016'][i];
        const blocked = await request(app)
          .post('/api/auth/login-parent')
          .set('x-vercel-forwarded-for', `198.51.100.${20 + i}`)
          .send({ phone: '081200000160', studentId: bypassVariant, password: 'CorrectPass016!' });
        assert.equal(blocked.status, 429, `Varian "${bypassVariant}" wajib diblokir 429 (tidak boleh bypass lockout BFA-016)`);
        assert.equal(blocked.body.error?.code, 'RATE_LIMITED');
        assert.ok(Number(blocked.headers['retry-after']) >= 1);
      }
      assert.equal(authCalls, 3, 'Tidak boleh ada percobaan yang menembus ke authenticateParentAndIssueToken saat terkunci');
      assert.equal(loginLimiter.getIdentityBucketSize(), 2);

      // 3. Isolasi saudara: Adik ("17" -> BFA-017) pada nomor WA sama tetap dapat login normal (200)
      const siblingOk = await request(app)
        .post('/api/auth/login-parent')
        .set('x-vercel-forwarded-for', '198.51.100.70')
        .send({ phone: '081200000160', studentId: '17', password: 'CorrectPass017!' });
      assert.equal(siblingOk.status, 200, 'Lockout pada BFA-016 tidak boleh mengunci saudara BFA-017');
      assert.equal(siblingOk.body.user?.studentId, 'BFA-017');

      // Login sukses adik TIDAK boleh membuka lockout BFA-016 pada format mana pun
      const stillLocked = await request(app)
        .post('/api/auth/login-parent')
        .set('x-vercel-forwarded-for', '198.51.100.71')
        .send({ phone: '081200000160', studentId: '016', password: 'CorrectPass016!' });
      assert.equal(stillLocked.status, 429);

      // 4. Isolasi antar-parent: Parent lain (081299998888, BFA-999) tetap dapat login (200)
      const otherParentOk = await request(app)
        .post('/api/auth/login-parent')
        .set('x-vercel-forwarded-for', '198.51.100.72')
        .send({ phone: '081299998888', studentId: '999', password: 'CorrectPass999!' });
      assert.equal(otherParentOk.status, 200);
      assert.equal(otherParentOk.body.user?.studentId, 'BFA-999');

      // 5. Input invalid ("", "BFA-16A", "ABC-016", "INVALID-ID") tidak pernah bypass autentikasi maupun rate limit
      for (const invalidId of ['', 'BFA-16A', 'ABC-016']) {
        const invRes = await request(app)
          .post('/api/auth/login-parent')
          .set('x-vercel-forwarded-for', '198.51.100.80')
          .send({ phone: '081200000160', studentId: invalidId, password: 'CorrectPass016!' });
        assert.equal(invRes.status, 401, `Input invalid "${invalidId}" wajib ditolak 401 tanpa bypass`);
        assert.equal(invRes.body.error?.code, 'INVALID_CREDENTIALS');
      }
      // groupKey (3 dari BFA-016 + 3 dari invalid = 6 == groupLimit) sekarang penuh -> percobaan invalid lanjutan 429!
      const invalidFloodBlocked = await request(app)
        .post('/api/auth/login-parent')
        .set('x-vercel-forwarded-for', '198.51.100.81')
        .send({ phone: '081200000160', studentId: 'INVALID-FLOOD', password: 'CorrectPass016!' });
      assert.equal(invalidFloodBlocked.status, 429, 'Flood input invalid tetap wajib terblokir 429 oleh groupKey');
      assert.ok(Number(invalidFloodBlocked.headers['retry-after']) >= 1);

      // 6. Privacy check: nol nomor WA / studentId mentah pada seluruh key limiter
      for (const key of loginLimiter.buckets.keys()) {
        assert.equal(key.includes('081200000160'), false);
        assert.equal(key.includes('081299998888'), false);
        assert.equal(key.includes('BFA-016'), false);
        assert.equal(key.includes('016'), false);
        assert.match(key, /^[a-f0-9]{32}$/);
      }

      // 7. Limiter failure tetap fail-closed 503 RATE_LIMITER_UNAVAILABLE
      const callsBeforeBroken = authCalls;
      const brokenLimiter = new SlidingWindowLoginRateLimiter();
      brokenLimiter.checkAndConsume = () => {
        throw new Error('CANONICAL_LOGIN_LIMITER_DOWN');
      };
      const brokenApp = buildTestApp(store, service, brokenLimiter);
      const failClosedRes = await request(brokenApp)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: '016', password: 'CorrectPass016!' });
      assert.equal(failClosedRes.status, 503);
      assert.equal(failClosedRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
      assert.equal(authCalls, callsBeforeBroken);
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }
  });

  await test('[EXPRESS/SUPERTEST] VERIFY-B-M-01.2: POST /api/parent/switch-student menyatukan variasi format Student ID ekuivalen ke 1 bucket, memblokir bypass lintas format dengan 429 + Retry-After, menjaga isolasi, menolak input invalid & fail-closed 503', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-999', name: 'Siswa Lain 999', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-999', { phone: '081299998888' });
    await store.syncParentPhoneIndex('BFA-999', null, '081299998888');

    const service = new TrustedBackendService(store, 'legacy');
    let switchCalls = 0;
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = async (params) => {
      switchCalls++;
      return await origSwitch({
        ...params,
        customTokenSigner: async ({ uid, claims }) => `switched-jwt-${uid}-${claims.studentId}`,
      });
    };

    const switchLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 30,
    });
    const app = buildTestApp(store, service, undefined, { parentSwitchRateLimiter: switchLimiter });

    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      // 1. 3 switch lintas format ekuivalen ("BFA-017", "017", "17") dan IP berbeda -> semuanya resolve ke BFA-017
      const variants = ['BFA-017', '017', '17'];
      for (let i = 0; i < variants.length; i++) {
        const ok = await request(app)
          .post('/api/parent/switch-student')
          .set('Authorization', 'Bearer parent-016')
          .set('x-vercel-forwarded-for', `203.0.113.${50 + i}`)
          .send({ studentId: variants[i] });
        assert.equal(ok.status, 200);
        assert.equal(ok.body.user?.studentId, 'BFA-017');
      }
      assert.equal(switchCalls, 3);
      assert.equal(
        switchLimiter.getIdentityBucketSize(),
        2,
        '3 format ekuivalen switch-student wajib menggunakan 1 identityKey + 1 groupKey (total 2)'
      );

      // 2. Percobaan ke-4..6 dengan varian ekuivalen ("0017", "BFA 17", "BFA_17") -> WAJIB 429 & switchCalls tetap 3!
      for (let i = 0; i < 3; i++) {
        const bypassVariant = ['0017', 'BFA 17', 'BFA_17'][i];
        const blocked = await request(app)
          .post('/api/parent/switch-student')
          .set('Authorization', 'Bearer parent-016')
          .set('x-vercel-forwarded-for', `198.51.100.${90 + i}`)
          .send({ studentId: bypassVariant });
        assert.equal(blocked.status, 429, `Switch-student varian "${bypassVariant}" wajib diblokir 429`);
        assert.equal(blocked.body.error?.code, 'RATE_LIMITED');
        assert.ok(Number(blocked.headers['retry-after']) >= 1);
      }
      assert.equal(switchCalls, 3, 'Request yang diblokir 429 tidak boleh memanggil switchParentStudentAndIssueToken');
      assert.equal(switchLimiter.getIdentityBucketSize(), 2);

      // 3. Isolasi saudara: switch ke Kakak ("16" -> BFA-016) tetap berhasil (200)
      const siblingOk = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.110')
        .send({ studentId: '16' });
      assert.equal(siblingOk.status, 200);
      assert.equal(siblingOk.body.user?.studentId, 'BFA-016');

      // 4. Isolasi antar-parent: parent-999 tetap dapat switch ke "0999" -> BFA-999
      const otherParentOk = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-999')
        .set('x-vercel-forwarded-for', '198.51.100.111')
        .send({ studentId: '0999' });
      assert.equal(otherParentOk.status, 200);
      assert.equal(otherParentOk.body.user?.studentId, 'BFA-999');

      // 5. Input invalid ("", "BFA-17A", "INVALID-XYZ") ditolak 403 PERMISSION_DENIED tanpa bypass
      for (const invalidTarget of ['', 'BFA-17A', 'INVALID-XYZ']) {
        const invRes = await request(app)
          .post('/api/parent/switch-student')
          .set('Authorization', 'Bearer parent-016')
          .set('x-vercel-forwarded-for', '198.51.100.112')
          .send({ studentId: invalidTarget });
        assert.equal(invRes.status, 403, `Target invalid "${invalidTarget}" wajib ditolak 403`);
        assert.equal(invRes.body.error?.code, 'PERMISSION_DENIED');
      }

      // 6. Privacy check: nol actorId / studentId / nomor WA mentah pada key
      for (const key of switchLimiter.buckets.keys()) {
        assert.equal(key.includes('parent-016'), false);
        assert.equal(key.includes('BFA-017'), false);
        assert.equal(key.includes('017'), false);
        assert.match(key, /^[a-f0-9]{32}$/);
      }

      // 7. Limiter failure -> fail-closed 503 RATE_LIMITER_UNAVAILABLE tanpa memanggil switch
      const callsBeforeBroken = switchCalls;
      const brokenLimiter = new SlidingWindowLoginRateLimiter();
      brokenLimiter.checkAndConsume = () => {
        throw new Error('CANONICAL_SWITCH_LIMITER_DOWN');
      };
      const brokenApp = buildTestApp(store, service, undefined, { parentSwitchRateLimiter: brokenLimiter });
      const failClosedRes = await request(brokenApp)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .send({ studentId: '016' });
      assert.equal(failClosedRes.status, 503);
      assert.equal(failClosedRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
      assert.equal(switchCalls, callsBeforeBroken);
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }
  });

  // =========================================================================
  // 13. PHASE 3B.7.2 TASK D — VERIFY-B-L-01, L-02, L-03 HARDENING
  // =========================================================================
  console.log('\n[13. PHASE 3B.7.2 TASK D] VERIFY-B-L-01, L-02, L-03 Bounded State, Catch Confirm & Pre-Auth IP Limit:');

  await test('[EXPRESS/SUPERTEST] VERIFY-B-L-01.1: Kapasitas penuh seluruhnya oleh lockout aktif mengembalikan HTTP 503 fail-closed tanpa menggusur lockout aktif atau mengeksekusi service', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Siswa 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('Pass016!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    let authCalls = 0;
    const origAuth = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = async (params) => {
      authCalls++;
      return await origAuth({ ...params, customTokenSigner: async ({ uid }) => `jwt-${uid}` });
    };

    const tightLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 30,
      maxTrackedKeys: 1,
      maxGroupKeys: 1,
      maxLockedKeys: 1,
      maxTentativeKeys: 1,
    });
    const app = buildTestApp(store, service, tightLimiter);

    // Kunci satu-satunya slot (BFA-016) dengan 2 gagal
    for (let i = 0; i < 2; i++) {
      const r = await request(app)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: 'BFA-016', password: `Wrong-${i}` });
      assert.equal(r.status, 401);
    }
    assert.equal(authCalls, 2);
    assert.equal(tightLimiter.getLockedIdentitySize(), 1);

    // Request untuk identity baru saat seluruh kapasitas terisi lockout aktif -> WAJIB 503 fail-closed!
    const overflowRes = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081299998888', studentId: 'BFA-999', password: 'AnyPassword!' });
    assert.equal(overflowRes.status, 503, 'Kapasitas penuh tanpa entry aman wajib fail-closed 503');
    assert.equal(overflowRes.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.ok(Number(overflowRes.headers['retry-after']) >= 1);
    assert.equal(authCalls, 2, 'Service auth TIDAK boleh dieksekusi saat CAPACITY_LIMIT');

    // Lockout BFA-016 tetap aktif dan tidak tergusur -> masih 429 RATE_LIMITED meski sandi benar
    const stillLocked = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'Pass016!' });
    assert.equal(stillLocked.status, 429);
    assert.equal(stillLocked.body.error?.code, 'RATE_LIMITED');
    assert.equal(authCalls, 2);
  });

  await test('[EXPRESS/SUPERTEST] VERIFY-B-L-02.1: Exception pada catch (/auth/login-parent, /parent/switch-student, /parent/students/:studentId/password) memanggil confirmFailure(), tidak meninggalkan tentative menggantung, menjaga lockout, & tidak membocorkan detail exception internal', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('CurrentPass016!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    // 1. /auth/login-parent: exception pada percobaan ke-2 (ambang lockout)
    const loginService = new TrustedBackendService(store, 'legacy');
    let loginAttemptCount = 0;
    loginService.authenticateParentAndIssueToken = async () => {
      loginAttemptCount++;
      if (loginAttemptCount === 2) {
        throw new Error('SECRET_INTERNAL_DB_URI_081200000160');
      }
      return { success: false, status: 'INVALID_CREDENTIALS' };
    };
    const loginLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
    });
    const loginApp = buildTestApp(store, loginService, loginLimiter);

    const l1 = await request(loginApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'Wrong1' });
    assert.equal(l1.status, 401);

    const l2 = await request(loginApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: '016', password: 'Wrong2' });
    assert.equal(l2.status, 500);
    assert.equal(
      JSON.stringify(l2.body).includes('SECRET_INTERNAL_DB_URI'),
      false,
      'Respons 500 login-parent tidak boleh membocorkan detail exception internal'
    );
    assert.equal(loginLimiter.getTentativeLockSize(), 0, 'catch login-parent wajib mengonfirmasi kegagalan agar tentative tidak menggantung');
    assert.equal(loginLimiter.isIdentityLocked({ phone: '081200000160', studentId: 'BFA-016' }).locked, true);
    assert.equal(
      loginLimiter.recordSuccess({ sourceIp: '127.0.0.1', phone: '081200000160', studentId: 'BFA-016' }),
      false
    );
    const l3 = await request(loginApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CurrentPass016!' });
    assert.equal(l3.status, 429);

    // 2. /parent/switch-student: exception pada percobaan ke-2 (ambang lockout)
    const switchService = new TrustedBackendService(store, 'legacy');
    let switchCount = 0;
    switchService.switchParentStudentAndIssueToken = async () => {
      switchCount++;
      if (switchCount === 2) {
        throw new Error('SECRET_SWITCH_SIGNER_KEY_LEAK');
      }
      throw Object.assign(new Error('PERMISSION_DENIED: Ditolak'), { statusCode: 403, code: 'PERMISSION_DENIED' });
    };
    const switchLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
    });
    const switchApp = buildTestApp(store, switchService, undefined, { parentSwitchRateLimiter: switchLimiter });

    const s1 = await request(switchApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(s1.status, 403);
    const s2 = await request(switchApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: '017' });
    assert.equal(s2.status, 500);
    assert.equal(JSON.stringify(s2.body).includes('SECRET_SWITCH_SIGNER_KEY_LEAK'), false);
    assert.equal(switchLimiter.getTentativeLockSize(), 0, 'catch switch-student wajib membersihkan tentativeLockAttemptId');
    const s3 = await request(switchApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(s3.status, 429);

    // 3. /parent/students/:studentId/password: 401 throw (sandi lama salah) & 500 throw pada ambang lockout
    const pwService = new TrustedBackendService(store, 'legacy');
    const pwLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
    });
    const pwApp = buildTestApp(store, pwService, undefined, { parentPasswordRateLimiter: pwLimiter });

    const p1 = await request(pwApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'WrongOldPassword1!', newPassword: 'NewValidPassword1!' });
    assert.equal(p1.status, 401);
    const p2 = await request(pwApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'WrongOldPassword2!', newPassword: 'NewValidPassword2!' });
    assert.equal(p2.status, 401);
    assert.equal(pwLimiter.getTentativeLockSize(), 0, 'catch password 401 wajib mengonfirmasi kegagalan & tidak menggantung tentative');
    const p3 = await request(pwApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewValidPassword3!' });
    assert.equal(p3.status, 429);
  });

  await test('[EXPRESS/SUPERTEST] VERIFY-B-L-03.1: Pre-auth IP rate limit memblokir flood Bearer token palsu (429) SEBELUM verifyTokenAndGetClaims dipanggil pada /parent/switch-student & /parent/students/:studentId/password, tidak menyentuh identity bucket, kebal X-Forwarded-For, & fail-closed 503', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('CurrentPass016!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    let switchServiceCalls = 0;
    let pwServiceCalls = 0;
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = async (params) => {
      switchServiceCalls++;
      return await origSwitch({
        ...params,
        customTokenSigner: async ({ uid, claims }) => `jwt-${uid}-${claims.studentId}`,
      });
    };
    const origChangePw = service.changeStudentPasswordByParent.bind(service);
    service.changeStudentPasswordByParent = async (sid, cur, next) => {
      pwServiceCalls++;
      return await origChangePw(sid, cur, next);
    };

    let tokenVerifyCalls = 0;
    const switchLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 3,
    });
    const pwLimiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 3,
    });
    const app = buildTestApp(store, service, undefined, {
      parentSwitchRateLimiter: switchLimiter,
      parentPasswordRateLimiter: pwLimiter,
      onTokenVerify: () => {
        tokenVerifyCalls++;
      },
    });

    // 1. Flood 5 Bearer token palsu pada /parent/switch-student dengan X-Forwarded-For palsu (diabaikan non-Vercel)
    for (let i = 1; i <= 3; i++) {
      const r = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', `Bearer forged-switch-token-${i}`)
        .set('X-Forwarded-For', `198.51.100.${i}`)
        .send({ studentId: 'BFA-017' });
      assert.equal(r.status, 401);
    }
    assert.equal(tokenVerifyCalls, 3);
    assert.equal(switchServiceCalls, 0);
    assert.equal(switchLimiter.getIdentityBucketSize(), 0, 'Token invalid TIDAK BOLEH mengonsumsi identity/group bucket');

    // Percobaan ke-4 & ke-5 dengan XFF dipalsukan -> WAJIB 429 SEBELUM verifyTokenAndGetClaims dipanggil!
    for (let i = 4; i <= 5; i++) {
      const blocked = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', `Bearer forged-switch-token-${i}`)
        .set('X-Forwarded-For', `203.0.113.${i}`)
        .send({ studentId: 'BFA-017' });
      assert.equal(blocked.status, 429, 'Flood token palsu switch-student wajib terkena 429 sebelum verifyToken');
      assert.equal(blocked.body.error?.code, 'RATE_LIMITED');
      assert.ok(Number(blocked.headers['retry-after']) >= 1);
    }
    assert.equal(tokenVerifyCalls, 3, 'verifyTokenAndGetClaims TIDAK BOLEH dipanggil saat pre-auth IP limiter menolak');
    assert.equal(switchServiceCalls, 0);
    assert.equal(switchLimiter.getIdentityBucketSize(), 0);

    // 2. Flood 5 Bearer token palsu pada /parent/students/BFA-016/password dengan XFF palsu
    const verifyCallsBeforePw = tokenVerifyCalls;
    for (let i = 1; i <= 3; i++) {
      const r = await request(app)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', `Bearer forged-pw-token-${i}`)
        .set('X-Forwarded-For', `198.51.100.${50 + i}`)
        .send({ currentPassword: 'x', newPassword: 'NewPassword123!' });
      assert.equal(r.status, 401);
    }
    assert.equal(tokenVerifyCalls, verifyCallsBeforePw + 3);
    assert.equal(pwServiceCalls, 0);
    assert.equal(pwLimiter.getIdentityBucketSize(), 0, 'Token invalid password TIDAK BOLEH menyentuh identity bucket');

    const pwBlocked = await request(app)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer forged-pw-token-4')
      .set('X-Forwarded-For', '203.0.113.99')
      .send({ currentPassword: 'x', newPassword: 'NewPassword123!' });
    assert.equal(pwBlocked.status, 429);
    assert.equal(pwBlocked.body.error?.code, 'RATE_LIMITED');
    assert.ok(Number(pwBlocked.headers['retry-after']) >= 1);
    assert.equal(tokenVerifyCalls, verifyCallsBeforePw + 3, 'verifyTokenAndGetClaims tidak boleh dipanggil setelah IP flood 429');
    assert.equal(pwServiceCalls, 0);

    // 3. Token VALID dari IP Vercel berbeda tetap terkena identity limiter lintas varian format ("BFA-017" & "017")
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const v1 = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.201')
        .send({ studentId: 'BFA-017' });
      assert.equal(v1.status, 200);
      const v2 = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.202')
        .send({ studentId: '017' });
      assert.equal(v2.status, 200);
      // Percobaan ke-3 pada identitas sama dengan format "17" & IP baru -> tetap 429 IDENTITY_LIMIT!
      const v3 = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.203')
        .send({ studentId: '17' });
      assert.equal(v3.status, 429);
      assert.equal(switchServiceCalls, 2);

      // Saudara BFA-016 tetap terisolasi dan berhasil
      const sibOk = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .set('x-vercel-forwarded-for', '198.51.100.204')
        .send({ studentId: 'BFA-016' });
      assert.equal(sibOk.status, 200);
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }

    // 4. Kegagalan pre-auth IP limiter -> fail-closed 503 SEBELUM verifyTokenAndGetClaims dan service dipanggil!
    let verifyCallsOnBroken = 0;
    const brokenIpSwitchLimiter = new SlidingWindowLoginRateLimiter();
    brokenIpSwitchLimiter.checkAndConsumeIpOnly = () => {
      throw new Error('PRE_AUTH_IP_STORE_DOWN');
    };
    const brokenIpPwLimiter = new SlidingWindowLoginRateLimiter();
    brokenIpPwLimiter.checkAndConsumeIpOnly = () => {
      throw new Error('PRE_AUTH_IP_STORE_DOWN');
    };
    const brokenIpApp = buildTestApp(store, service, undefined, {
      parentSwitchRateLimiter: brokenIpSwitchLimiter,
      parentPasswordRateLimiter: brokenIpPwLimiter,
      onTokenVerify: () => {
        verifyCallsOnBroken++;
      },
    });
    const swCallsBefore = switchServiceCalls;
    const pwCallsBefore = pwServiceCalls;

    const sw503 = await request(brokenIpApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(sw503.status, 503);
    assert.equal(sw503.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');

    const pw503 = await request(brokenIpApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'Blocked503Password!' });
    assert.equal(pw503.status, 503);
    assert.equal(pw503.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');

    assert.equal(verifyCallsOnBroken, 0, 'Token verification TIDAK BOLEH dipanggil saat pre-auth IP limiter fail-closed 503');
    assert.equal(switchServiceCalls, swCallsBefore);
    assert.equal(pwServiceCalls, pwCallsBefore);
  });

  // =========================================================================
  // 14. PHASE 3B.7.4 TASK E / STAGE E2.2 — ASYNC DISTRIBUTED RATE LIMITER INTEGRATION
  // =========================================================================
  console.log('\n[14. PHASE 3B.7.4 TASK E / STAGE E2.2] Async Distributed Rate Limiter Integration:');

  const E22_TEST_HMAC_SECRET = 'bfa_e22_integration_hmac_secret_0123456789abcdef';

  await test('[EXPRESS/SUPERTEST] E2.2.1: STORE_UNAVAILABLE (FailClosedUnconfigured & Upstash mock error/timeout/redirect) mengembalikan HTTP 503 + Retry-After pada ke-3 endpoint dengan 0 panggilan auth/service dan tanpa bocoran rahasia', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', {
      passwordHash: await hashPasswordAsync('CurrentPass016!'),
      hashAlgorithm: 'scrypt',
    });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    let loginCalls = 0;
    let switchCalls = 0;
    let pwCalls = 0;
    let tokenVerifyCalls = 0;
    service.authenticateParentAndIssueToken = async () => {
      loginCalls++;
      return { success: true, status: 'AUTHENTICATED', token: 'must-not-run' };
    };
    service.switchParentStudentAndIssueToken = async () => {
      switchCalls++;
      return { success: true, status: 'AUTHENTICATED', token: 'must-not-run' };
    };
    service.changeStudentPasswordByParent = async () => {
      pwCalls++;
      return { success: true, studentId: 'BFA-016', hasCustomPassword: true };
    };

    // 1. FailClosedUnconfiguredRateLimiter pada ketiga scope
    const failClosedApp = buildTestApp(
      store,
      service,
      new FailClosedUnconfiguredRateLimiter('parent_login', 'SIMULATED_UNCONFIGURED_LOGIN'),
      {
        parentSwitchRateLimiter: new FailClosedUnconfiguredRateLimiter('parent_switch', 'SIMULATED_UNCONFIGURED_SWITCH'),
        parentPasswordRateLimiter: new FailClosedUnconfiguredRateLimiter('parent_password', 'SIMULATED_UNCONFIGURED_PW'),
        onTokenVerify: () => {
          tokenVerifyCalls++;
        },
      }
    );

    const login503 = await request(failClosedApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CurrentPass016!' });
    const switch503 = await request(failClosedApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    const pw503 = await request(failClosedApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' });

    for (const [label, res] of [
      ['login-parent', login503],
      ['switch-student', switch503],
      ['password', pw503],
    ] as const) {
      assert.equal(res.status, 503, `${label} wajib fail-closed HTTP 503 pada STORE_UNAVAILABLE`);
      assert.equal(res.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
      assert.ok(Number(res.headers['retry-after']) >= 1, `${label} wajib menyertakan Retry-After valid`);
      assert.equal(JSON.stringify(res.body).includes('SIMULATED_UNCONFIGURED'), false);
    }

    // 2. UpstashRedisRateLimitStore dengan mock fetch gagal (redirect:error TypeError)
    const failingUpstashToken = 'SUPER_SECRET_UPSTASH_TOKEN_MUST_NOT_LEAK';
    const failingFetch: typeof fetch = async () => {
      throw new TypeError(`Network failure with ${failingUpstashToken}`);
    };
    const makeDownRedisLimiter = (scope: 'parent_login' | 'parent_switch' | 'parent_password') =>
      new DistributedLoginRateLimiter({
        scope,
        store: new UpstashRedisRateLimitStore({
          restUrl: 'https://down-e22.upstash.test',
          restToken: failingUpstashToken,
          operationTimeoutMs: 400,
          fetchImpl: failingFetch,
        }),
        hmacSecret: E22_TEST_HMAC_SECRET,
      });

    const redisDownApp = buildTestApp(store, service, makeDownRedisLimiter('parent_login'), {
      parentSwitchRateLimiter: makeDownRedisLimiter('parent_switch'),
      parentPasswordRateLimiter: makeDownRedisLimiter('parent_password'),
      onTokenVerify: () => {
        tokenVerifyCalls++;
      },
    });

    const rLogin = await request(redisDownApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CurrentPass016!' });
    const rSwitch = await request(redisDownApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    const rPw = await request(redisDownApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' });

    for (const [label, res] of [
      ['redis-down login', rLogin],
      ['redis-down switch', rSwitch],
      ['redis-down password', rPw],
    ] as const) {
      assert.equal(res.status, 503, `${label} wajib HTTP 503 saat Upstash store tidak tersedia`);
      assert.equal(res.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
      assert.ok(Number(res.headers['retry-after']) >= 1);
      const serialized = JSON.stringify(res.body);
      assert.equal(serialized.includes(failingUpstashToken), false, 'Token Upstash tidak boleh bocor');
      assert.equal(serialized.includes(E22_TEST_HMAC_SECRET), false, 'HMAC secret tidak boleh bocor');
    }

    assert.equal(loginCalls, 0, '0 panggilan authenticateParentAndIssueToken saat STORE_UNAVAILABLE');
    assert.equal(switchCalls, 0, '0 panggilan switchParentStudentAndIssueToken saat STORE_UNAVAILABLE');
    assert.equal(pwCalls, 0, '0 panggilan changeStudentPasswordByParent saat STORE_UNAVAILABLE');
    assert.equal(tokenVerifyCalls, 0, '0 panggilan verifyTokenAndGetClaims saat pre-auth STORE_UNAVAILABLE');
  });

  await test('[EXPRESS/SUPERTEST] E2.2.2: CAPACITY_LIMIT pada DistributedLoginRateLimiter mengembalikan HTTP 503 + Retry-After pada ke-3 endpoint, 0 panggilan service, dan tidak menggusur lockout aktif', async () => {
    const store = new InMemoryBackendStore();
    const passHash = await hashPasswordAsync('CurrentPass016!');
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', { passwordHash: passHash, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-017', { passwordHash: passHash, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-999', name: 'Parent Lain 999', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-999', { phone: '081299998888' });
    await store.saveStudentSecurity('BFA-999', { passwordHash: passHash, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-999', null, '081299998888');

    const service = new TrustedBackendService(store, 'legacy');
    let loginCalls = 0;
    let switchCalls = 0;
    let pwCalls = 0;
    const origLogin = service.authenticateParentAndIssueToken.bind(service);
    service.authenticateParentAndIssueToken = async (p) => {
      loginCalls++;
      return await origLogin({ ...p, customTokenSigner: async ({ uid }) => `jwt-${uid}` });
    };
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = async (p) => {
      switchCalls++;
      return await origSwitch({ ...p, customTokenSigner: async ({ uid }) => `jwt-${uid}` });
    };
    const origPw = service.changeStudentPasswordByParent.bind(service);
    service.changeStudentPasswordByParent = async (sid, cur, next) => {
      pwCalls++;
      return await origPw(sid, cur, next);
    };

    const tightCfg = {
      windowMs: 60_000,
      maxIdentityAttempts: 1,
      maxIpAttempts: 30,
      maxTrackedKeys: 1,
      maxGroupKeys: 1,
      maxLockedKeys: 1,
      maxTentativeKeys: 1,
    };
    const loginLim = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: new InMemoryRateLimitStore(),
      config: tightCfg,
      hmacSecret: E22_TEST_HMAC_SECRET,
    });
    const switchLim = new DistributedLoginRateLimiter({
      scope: 'parent_switch',
      store: new InMemoryRateLimitStore(),
      config: tightCfg,
      hmacSecret: E22_TEST_HMAC_SECRET,
    });
    const pwLim = new DistributedLoginRateLimiter({
      scope: 'parent_password',
      store: new InMemoryRateLimitStore(),
      config: tightCfg,
      hmacSecret: E22_TEST_HMAC_SECRET,
    });

    const app = buildTestApp(store, service, loginLim, {
      parentSwitchRateLimiter: switchLim,
      parentPasswordRateLimiter: pwLim,
    });

    // 1. Login: kunci slot tunggal BFA-016, lalu user baru BFA-999 -> 503 CAPACITY_LIMIT (0 service call)
    assert.equal(
      (await request(app).post('/api/auth/login-parent').send({ phone: '081200000160', studentId: 'BFA-016', password: 'Wrong' })).status,
      401
    );
    assert.equal(loginCalls, 1);
    const loginCap = await request(app)
      .post('/api/auth/login-parent')
      .send({ phone: '081299998888', studentId: 'BFA-999', password: 'CurrentPass016!' });
    assert.equal(loginCap.status, 503);
    assert.equal(loginCap.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.ok(Number(loginCap.headers['retry-after']) >= 1);
    assert.equal(loginCalls, 1);
    // Lockout BFA-016 tidak boleh tergusur -> masih 429
    assert.equal(
      (await request(app).post('/api/auth/login-parent').send({ phone: '081200000160', studentId: '016', password: 'CurrentPass016!' })).status,
      429
    );

    // 2. Switch-student: isi slot tunggal parent-016/BFA-017, lalu parent-999/BFA-999 -> 503 CAPACITY_LIMIT
    assert.equal(
      (await request(app).post('/api/parent/switch-student').set('Authorization', 'Bearer parent-016').send({ studentId: 'BFA-017' })).status,
      200
    );
    assert.equal(switchCalls, 1);
    const switchCap = await request(app)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-999')
      .send({ studentId: 'BFA-999' });
    assert.equal(switchCap.status, 503);
    assert.equal(switchCap.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.ok(Number(switchCap.headers['retry-after']) >= 1);
    assert.equal(switchCalls, 1);
    // Lockout parent-016/BFA-017 tetap aktif -> 429
    assert.equal(
      (await request(app).post('/api/parent/switch-student').set('Authorization', 'Bearer parent-016').send({ studentId: '17' })).status,
      429
    );

    // 3. Password: kunci slot tunggal parent-016/BFA-016, lalu parent-999/BFA-999 -> 503 CAPACITY_LIMIT
    assert.equal(
      (
        await request(app)
          .post('/api/parent/students/BFA-016/password')
          .set('Authorization', 'Bearer parent-016')
          .send({ currentPassword: 'Wrong', newPassword: 'NewPassword2026!' })
      ).status,
      401
    );
    assert.equal(pwCalls, 1);
    const pwCap = await request(app)
      .post('/api/parent/students/BFA-999/password')
      .set('Authorization', 'Bearer parent-999')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' });
    assert.equal(pwCap.status, 503);
    assert.equal(pwCap.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.ok(Number(pwCap.headers['retry-after']) >= 1);
    assert.equal(pwCalls, 1);
    // Lockout parent-016/BFA-016 tetap aktif -> 429
    assert.equal(
      (
        await request(app)
          .post('/api/parent/students/BFA-016/password')
          .set('Authorization', 'Bearer parent-016')
          .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' })
      ).status,
      429
    );
  });

  await test('[EXPRESS/SUPERTEST] E2.2.3: DistributedLoginRateLimiter 2-phase IP limiter (switch & password) tidak menghitung ganda IP & memblokir flood Bearer token palsu (429) SEBELUM verifyTokenAndGetClaims', async () => {
    const store = new InMemoryBackendStore();
    const passHash = await hashPasswordAsync('CurrentPass016!');
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', { passwordHash: passHash, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');
    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    const origSwitch = service.switchParentStudentAndIssueToken.bind(service);
    service.switchParentStudentAndIssueToken = async (p) =>
      origSwitch({ ...p, customTokenSigner: async ({ uid, claims }) => `jwt-${uid}-${claims.studentId}` });

    // 1. Verifikasi 2-phase tidak double-count IP: maxIpAttempts = 3 -> tepat 3 request valid lolos, ke-4 diblokir 429 SEBELUM verifyToken!
    let verifyCallsValid = 0;
    const switchStoreA = new InMemoryRateLimitStore();
    const pwStoreA = new InMemoryRateLimitStore();
    const appNoDouble = buildTestApp(store, service, undefined, {
      parentSwitchRateLimiter: new DistributedLoginRateLimiter({
        scope: 'parent_switch',
        store: switchStoreA,
        config: { windowMs: 60_000, maxIpAttempts: 3, maxIdentityAttempts: 10 },
        hmacSecret: E22_TEST_HMAC_SECRET,
      }),
      parentPasswordRateLimiter: new DistributedLoginRateLimiter({
        scope: 'parent_password',
        store: pwStoreA,
        config: { windowMs: 60_000, maxIpAttempts: 3, maxIdentityAttempts: 10 },
        hmacSecret: E22_TEST_HMAC_SECRET,
      }),
      onTokenVerify: () => {
        verifyCallsValid++;
      },
    });

    for (let i = 1; i <= 3; i++) {
      const ok = await request(appNoDouble)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .send({ studentId: 'BFA-017' });
      assert.equal(ok.status, 200, `Request valid switch ke-${i} wajib lolos (tidak boleh double-count IP)`);
    }
    assert.equal(verifyCallsValid, 3);
    const fourthSwitch = await request(appNoDouble)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(fourthSwitch.status, 429);
    assert.equal(fourthSwitch.body.error?.code, 'RATE_LIMITED');
    assert.ok(Number(fourthSwitch.headers['retry-after']) >= 1);
    assert.equal(verifyCallsValid, 3, 'Request ke-4 wajib diblokir 429 di Fase 1 sebelum verifyTokenAndGetClaims');

    // Hal yang sama untuk /parent/students/:studentId/password
    const verifyBeforePw = verifyCallsValid;
    for (let i = 1; i <= 3; i++) {
      const r = await request(appNoDouble)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', 'Bearer parent-016')
        .send({ currentPassword: `Wrong-${i}`, newPassword: 'NewStrongPassword2026!' });
      assert.equal(r.status, 401, `Request password ke-${i} wajib mencapai auth (tidak double-count IP)`);
    }
    assert.equal(verifyCallsValid, verifyBeforePw + 3);
    const fourthPw = await request(appNoDouble)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewStrongPassword2026!' });
    assert.equal(fourthPw.status, 429);
    assert.equal(verifyCallsValid, verifyBeforePw + 3, 'Request password ke-4 wajib terblokir di Fase 1 sebelum verifyToken');

    // 2. Flood Bearer token palsu dengan spoofed X-Forwarded-For -> terblokir 429 sebelum verifyToken & 0 identity bucket
    let floodVerifyCalls = 0;
    const floodSwitchStore = new InMemoryRateLimitStore();
    const floodPwStore = new InMemoryRateLimitStore();
    const floodApp = buildTestApp(store, service, undefined, {
      parentSwitchRateLimiter: new DistributedLoginRateLimiter({
        scope: 'parent_switch',
        store: floodSwitchStore,
        config: { windowMs: 60_000, maxIpAttempts: 2, maxIdentityAttempts: 5 },
        hmacSecret: E22_TEST_HMAC_SECRET,
      }),
      parentPasswordRateLimiter: new DistributedLoginRateLimiter({
        scope: 'parent_password',
        store: floodPwStore,
        config: { windowMs: 60_000, maxIpAttempts: 2, maxIdentityAttempts: 5 },
        hmacSecret: E22_TEST_HMAC_SECRET,
      }),
      onTokenVerify: () => {
        floodVerifyCalls++;
      },
    });

    for (let i = 1; i <= 2; i++) {
      const r = await request(floodApp)
        .post('/api/parent/switch-student')
        .set('Authorization', `Bearer fake-dist-sw-${i}`)
        .set('X-Forwarded-For', `198.51.100.${i}`)
        .send({ studentId: 'BFA-017' });
      assert.equal(r.status, 401);
    }
    const swFloodBlocked = await request(floodApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer fake-dist-sw-3')
      .set('X-Forwarded-For', '203.0.113.99')
      .send({ studentId: 'BFA-017' });
    assert.equal(swFloodBlocked.status, 429);
    assert.equal(floodVerifyCalls, 2, 'Flood token palsu switch wajib berhenti sebelum verifyToken');
    assert.equal(floodSwitchStore.getTrackedKeySnapshot().identityKeys.length, 0);

    for (let i = 1; i <= 2; i++) {
      const r = await request(floodApp)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', `Bearer fake-dist-pw-${i}`)
        .set('X-Forwarded-For', `198.51.100.${20 + i}`)
        .send({ currentPassword: 'x', newPassword: 'NewPassword2026!' });
      assert.equal(r.status, 401);
    }
    const pwFloodBlocked = await request(floodApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer fake-dist-pw-3')
      .set('X-Forwarded-For', '203.0.113.100')
      .send({ currentPassword: 'x', newPassword: 'NewPassword2026!' });
    assert.equal(pwFloodBlocked.status, 429);
    assert.equal(floodVerifyCalls, 4, 'Flood token palsu password wajib berhenti sebelum verifyToken');
    assert.equal(floodPwStore.getTrackedKeySnapshot().identityKeys.length, 0);
  });

  await test('[EXPRESS/SUPERTEST] E2.2.4: VERCEL=1, VERCEL_ENV=production, dan VERCEL_ENV=preview tanpa Redis/HMAC wajib fail-closed HTTP 503 pada ke-3 endpoint tanpa fallback Map dan 0 panggilan service', async () => {
    const store = new InMemoryBackendStore();
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    const service = new TrustedBackendService(store, 'legacy');
    let serviceInvocations = 0;
    let tokenVerifyInvocations = 0;
    service.authenticateParentAndIssueToken = async () => {
      serviceInvocations++;
      return { success: true, status: 'AUTHENTICATED', token: 'never' };
    };
    service.switchParentStudentAndIssueToken = async () => {
      serviceInvocations++;
      return { success: true, status: 'AUTHENTICATED', token: 'never' };
    };
    service.changeStudentPasswordByParent = async () => {
      serviceInvocations++;
      return { success: true, studentId: 'BFA-016', hasCustomPassword: true };
    };

    const deploymentEnvCases: Array<{ label: string; env: Record<string, string | undefined> }> = [
      { label: 'VERCEL=1 tanpa Redis/HMAC', env: { VERCEL: '1' } },
      { label: 'VERCEL_ENV=production tanpa Redis/HMAC (meski NODE_ENV=test)', env: { VERCEL_ENV: 'production', NODE_ENV: 'test' } },
      {
        label: 'VERCEL_ENV=preview dengan BFA_RATE_LIMIT_BACKEND=memory (wajib ditolak)',
        env: { VERCEL_ENV: 'preview', BFA_RATE_LIMIT_BACKEND: 'memory', BFA_ALLOW_LOCAL_MEMORY_RATE_LIMIT: 'true' },
      },
      {
        label: 'VERCEL=1 dengan Redis URL+Token tapi tanpa HMAC secret',
        env: {
          VERCEL: '1',
          UPSTASH_REDIS_REST_URL: 'https://valid-e22.upstash.test',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token-should-not-leak',
        },
      },
    ];

    for (const tc of deploymentEnvCases) {
      const app = buildTestApp(store, service, undefined, {
        rateLimitEnv: tc.env,
        onTokenVerify: () => {
          tokenVerifyInvocations++;
        },
      });

      const rLogin = await request(app)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: 'BFA-016', password: 'AnyPassword!' });
      const rSwitch = await request(app)
        .post('/api/parent/switch-student')
        .set('Authorization', 'Bearer parent-016')
        .send({ studentId: 'BFA-017' });
      const rPw = await request(app)
        .post('/api/parent/students/BFA-016/password')
        .set('Authorization', 'Bearer parent-016')
        .send({ currentPassword: 'Any', newPassword: 'NewPassword2026!' });

      for (const [ep, res] of [
        ['login-parent', rLogin],
        ['switch-student', rSwitch],
        ['password', rPw],
      ] as const) {
        assert.equal(res.status, 503, `${tc.label} (${ep}) wajib HTTP 503`);
        assert.equal(res.body.error?.code, 'RATE_LIMITER_UNAVAILABLE');
        assert.ok(Number(res.headers['retry-after']) >= 1);
        assert.equal(JSON.stringify(res.body).includes('secret-token-should-not-leak'), false);
      }
    }

    assert.equal(serviceInvocations, 0, '0 panggilan auth/switch/password service pada deployment fail-closed');
    assert.equal(tokenVerifyInvocations, 0, '0 panggilan verifyTokenAndGetClaims pada deployment fail-closed');
  });

  await test('[EXPRESS/SUPERTEST] E2.2.5: DistributedLoginRateLimiter recordSuccess hanya menghapus attemptId sendiri (lockout tetap terjaga), confirmFailure dipanggil saat gagal/exception catch, & kanonikalisasi Student ID zero-PII', async () => {
    const store = new InMemoryBackendStore();
    const passHash = await hashPasswordAsync('CorrectPass016!');
    await store.saveStudent(buildStudent({ id: 'BFA-016', name: 'Kakak 016', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-016', { phone: '081200000160' });
    await store.saveStudentSecurity('BFA-016', { passwordHash: passHash, hashAlgorithm: 'scrypt' });
    await store.syncParentPhoneIndex('BFA-016', null, '081200000160');

    await store.saveStudent(buildStudent({ id: 'BFA-017', name: 'Adik 017', hasCustomPassword: true }));
    await store.saveStudentPii('BFA-017', { phone: '081200000160' });
    await store.syncParentPhoneIndex('BFA-017', null, '081200000160');

    // 1. Interleaved concurrent login: Req A valid mulai dulu (ditahan), Req B & C gagal memicu lockout (maxIdentityAttempts=3),
    //    lalu Req A selesai & memanggil recordSuccess(attemptId_A) -> lockout dari B & C WAJIB TETAP AKTIF!
    const loginService = new TrustedBackendService(store, 'legacy');
    const origAuth = loginService.authenticateParentAndIssueToken.bind(loginService);
    let releaseReqA!: () => void;
    let reqAInFlight = false;
    let concurrentBOrCDuringReqA = false;
    const reqAStarted = new Promise<void>((resolve) => {
      loginService.authenticateParentAndIssueToken = async (params) => {
        if (params.password === 'CorrectPass016!') {
          reqAInFlight = true;
          const gate = new Promise<void>((r) => {
            releaseReqA = r;
          });
          resolve();
          try {
            await gate;
          } finally {
            reqAInFlight = false;
          }
        } else if (reqAInFlight) {
          concurrentBOrCDuringReqA = true;
        }
        return await origAuth({ ...params, customTokenSigner: async ({ uid }) => `jwt-${uid}` });
      };
    });

    const loginMemStore = new InMemoryRateLimitStore();
    const loginDistLim = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: loginMemStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 3, maxIpAttempts: 20 },
      hmacSecret: E22_TEST_HMAC_SECRET,
    });
    const interleavedApp = buildTestApp(store, loginService, loginDistLim);

    // Req A (valid, in-flight) -> consumes slot #1; .then() memulai eksekusi HTTP request Supertest secara konkuren
    const reqAPromise = request(interleavedApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'CorrectPass016!' })
      .then((res) => res);
    await reqAStarted;

    // Req B & Req C (wrong passwords, format ekuivalen "016" & "16") -> consume slots #2 & #3 saat Req A masih in-flight -> lockout!
    let reqA!: request.Response;
    try {
      const reqB = await request(interleavedApp)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: '016', password: 'WrongB' });
      const reqC = await request(interleavedApp)
        .post('/api/auth/login-parent')
        .send({ phone: '081200000160', studentId: '16', password: 'WrongC' });
      assert.equal(reqB.status, 401);
      assert.equal(reqC.status, 401);
      assert.equal(concurrentBOrCDuringReqA, true, 'Req B & C wajib berjalan konkuren saat Req A masih in-flight');
    } finally {
      // Lepaskan Req A -> 200 OK & recordSuccess(attemptId_A) hanya menghapus A, TIDAK membuka lockout B & C!
      releaseReqA?.();
      reqA = await reqAPromise;
    }
    assert.equal(reqA.status, 200);

    const reqD = await request(interleavedApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA_16', password: 'CorrectPass016!' });
    assert.equal(reqD.status, 429, 'recordSuccess(attemptId_A) TIDAK BOLEH membuka lockout aktif dari kegagalan B & C');
    assert.equal(reqD.body.error?.code, 'RATE_LIMITED');

    // Privacy check pada key di InMemoryRateLimitStore
    const snap = loginMemStore.getTrackedKeySnapshot();
    const allKeys = [
      ...snap.identityKeys,
      ...snap.groupKeys,
      ...snap.ipKeys,
      ...snap.lockedIdentityKeys,
      ...snap.lockedGroupKeys,
      ...snap.tentativeIdentityKeys,
      ...snap.tentativeGroupKeys,
    ];
    for (const k of allKeys) {
      assert.equal(k.includes('081200000160'), false);
      assert.equal(k.includes('BFA-016'), false);
      assert.equal(k.includes('016'), false);
    }

    // 2. Exception di catch pada ke-3 endpoint dengan DistributedLoginRateLimiter -> memanggil confirmFailure(string attemptId),
    //    tidak meninggalkan tentative menggantung, menjaga lockout, & tidak membocorkan detail exception!
    const errService = new TrustedBackendService(store, 'legacy');
    errService.authenticateParentAndIssueToken = async () => {
      throw new Error('E22_SECRET_LOGIN_EXCEPTION_LEAK');
    };
    errService.switchParentStudentAndIssueToken = async () => {
      throw new Error('E22_SECRET_SWITCH_EXCEPTION_LEAK');
    };
    errService.changeStudentPasswordByParent = async () => {
      throw new Error('E22_SECRET_PW_EXCEPTION_LEAK');
    };

    const catchLoginStore = new InMemoryRateLimitStore();
    const catchSwitchStore = new InMemoryRateLimitStore();
    const catchPwStore = new InMemoryRateLimitStore();
    const catchLoginLim = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: catchLoginStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 1, maxIpAttempts: 20 },
      hmacSecret: E22_TEST_HMAC_SECRET,
    });
    const catchSwitchLim = new DistributedLoginRateLimiter({
      scope: 'parent_switch',
      store: catchSwitchStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 1, maxIpAttempts: 20 },
      hmacSecret: E22_TEST_HMAC_SECRET,
    });
    const catchPwLim = new DistributedLoginRateLimiter({
      scope: 'parent_password',
      store: catchPwStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 1, maxIpAttempts: 20 },
      hmacSecret: E22_TEST_HMAC_SECRET,
    });

    let loginConfirmCalls = 0;
    let switchConfirmCalls = 0;
    let pwConfirmCalls = 0;
    const origLoginConfirm = catchLoginLim.confirmFailure.bind(catchLoginLim);
    catchLoginLim.confirmFailure = async (p) => {
      loginConfirmCalls++;
      assert.equal(typeof p.attemptId, 'string', 'attemptId distributed wajib string 32-char hex');
      return await origLoginConfirm(p);
    };
    const origSwitchConfirm = catchSwitchLim.confirmFailure.bind(catchSwitchLim);
    catchSwitchLim.confirmFailure = async (p) => {
      switchConfirmCalls++;
      assert.equal(typeof p.attemptId, 'string');
      return await origSwitchConfirm(p);
    };
    const origPwConfirm = catchPwLim.confirmFailure.bind(catchPwLim);
    catchPwLim.confirmFailure = async (p) => {
      pwConfirmCalls++;
      assert.equal(typeof p.attemptId, 'string');
      return await origPwConfirm(p);
    };

    const catchApp = buildTestApp(store, errService, catchLoginLim, {
      parentSwitchRateLimiter: catchSwitchLim,
      parentPasswordRateLimiter: catchPwLim,
    });

    const eLogin = await request(catchApp)
      .post('/api/auth/login-parent')
      .send({ phone: '081200000160', studentId: 'BFA-016', password: 'Wrong' });
    assert.equal(eLogin.status, 500);
    assert.equal(JSON.stringify(eLogin.body).includes('E22_SECRET_LOGIN_EXCEPTION_LEAK'), false);
    assert.equal(loginConfirmCalls, 1);
    assert.equal(catchLoginStore.getTrackedKeySnapshot().tentativeIdentityKeys.length, 0);
    assert.equal(
      (await request(catchApp).post('/api/auth/login-parent').send({ phone: '081200000160', studentId: '16', password: 'CorrectPass016!' })).status,
      429
    );

    const eSwitch = await request(catchApp)
      .post('/api/parent/switch-student')
      .set('Authorization', 'Bearer parent-016')
      .send({ studentId: 'BFA-017' });
    assert.equal(eSwitch.status, 500);
    assert.equal(JSON.stringify(eSwitch.body).includes('E22_SECRET_SWITCH_EXCEPTION_LEAK'), false);
    assert.equal(switchConfirmCalls, 1);
    assert.equal(catchSwitchStore.getTrackedKeySnapshot().tentativeIdentityKeys.length, 0);
    assert.equal(
      (await request(catchApp).post('/api/parent/switch-student').set('Authorization', 'Bearer parent-016').send({ studentId: '017' })).status,
      429
    );

    const ePw = await request(catchApp)
      .post('/api/parent/students/BFA-016/password')
      .set('Authorization', 'Bearer parent-016')
      .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' });
    assert.equal(ePw.status, 500);
    assert.equal(JSON.stringify(ePw.body).includes('E22_SECRET_PW_EXCEPTION_LEAK'), false);
    assert.equal(pwConfirmCalls, 1);
    assert.equal(catchPwStore.getTrackedKeySnapshot().tentativeIdentityKeys.length, 0);
    assert.equal(
      (
        await request(catchApp)
          .post('/api/parent/students/BFA-016/password')
          .set('Authorization', 'Bearer parent-016')
          .send({ currentPassword: 'CurrentPass016!', newPassword: 'NewPassword2026!' })
      ).status,
      429
    );
  });

  console.log(`\n🎉 PHASE 3B.6.6, 3B.6.8, 3B.7.0, 3B.7.1, 3B.7.2 & 3B.7.4 (E2.2) REMEDIATION TEST SUITE SELESAI: ${passed}/${passed} LULUS.`);
}

runPhase3b66Suite().catch((err) => {
  console.error('Phase 3B.6.6 Remediation Test Suite failed:', err);
  process.exit(1);
});
