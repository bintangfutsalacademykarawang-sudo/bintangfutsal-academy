/**
 * BFA HUB — PHASE 3B.7.0 TASK B (AUDIT-3B69-M-01)
 * Dedicated Unit Test Suite for `src/server/loginRateLimiter.ts`
 *
 * Covers:
 * - B1: recordSuccess() NEVER clears an active lockout (`lockedIdentityUntil > now`).
 * - B1: confirmFailure() cements tentative locks so even replaying attemptId cannot unlock.
 * - B1 & B4: Concurrent race between checkAndConsume(), confirmFailure(), and recordSuccess().
 * - B4: Two concurrent valid requests near limit; 4th concurrent request immediately blocked.
 * - B4: Different IPs with same identity (IP rotation immunity) vs same IP with different identities.
 * - B4: Sibling isolation (phone + actorId) and zero cross-account lockout/reset leakage.
 * - B4: Natural lockout expiration after windowMs cooldown.
 * - Privacy: Zero raw WhatsApp phone numbers or raw actor IDs stored in bucket keys.
 */

import assert from 'node:assert/strict';
import {
  SlidingWindowLoginRateLimiter,
  DEFAULT_PARENT_LOGIN_RATE_LIMIT,
  DEFAULT_PARENT_PASSWORD_RATE_LIMIT,
  DEFAULT_PARENT_SWITCH_RATE_LIMIT,
} from '../src/server/loginRateLimiter';
import { normalizeStudentIdInput } from '../src/server/trustedBackendService';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

async function runLoginRateLimiterTests() {
  console.log('======================================================================');
  console.log('🛡️ BFA HUB — DEDICATED LOGIN RATE LIMITER SUITE (AUDIT-3B69-M-01)');
  console.log('======================================================================');

  await test('B1.1: Direct recordSuccess() selama lockout aktif TIDAK membuka lockout dan mengembalikan false', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < 3; i++) {
      const res = limiter.checkAndConsume({
        sourceIp: `203.0.113.${10 + i}`,
        phone: '081200000160',
        studentId: 'BFA-016',
        now: t0 + i * 100,
      });
      assert.equal(res.allowed, true);
    }

    // Account is now actively locked
    const blockedBefore = limiter.checkOnly({
      sourceIp: '198.51.100.1',
      phone: '081200000160',
      studentId: 'BFA-016',
      now: t0 + 400,
    });
    assert.equal(blockedBefore.allowed, false);
    assert.equal(blockedBefore.reason, 'IDENTITY_LIMIT');
    assert.equal(
      limiter.isIdentityLocked({ phone: '081200000160', studentId: 'BFA-016', now: t0 + 400 }).locked,
      true
    );

    // Calling recordSuccess() without matching unconfirmed attemptId MUST NOT clear active lockout
    const cleared = limiter.recordSuccess({
      sourceIp: '198.51.100.1',
      phone: '081200000160',
      studentId: 'BFA-016',
      now: t0 + 500,
    });
    assert.equal(cleared, false, 'recordSuccess() wajib mengembalikan false saat lockout aktif');

    const blockedAfter = limiter.checkAndConsume({
      sourceIp: '198.51.100.2',
      phone: '081200000160',
      studentId: 'BFA-016',
      now: t0 + 600,
    });
    assert.equal(blockedAfter.allowed, false, 'Lockout aktif wajib tetap bertahan setelah recordSuccess()');
    assert.equal(blockedAfter.reason, 'IDENTITY_LIMIT');
  });

  await test('B1.2: confirmFailure() dan recordFailure() mengunci lockout permanen hingga cooldown meski attemptId diputar ulang', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_000_100_000;

    limiter.recordFailure({ sourceIp: '10.0.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 });
    limiter.recordFailure({ sourceIp: '10.0.0.2', phone: '081200000160', studentId: 'BFA-016', now: t0 + 10 });
    const third = limiter.checkAndConsume({
      sourceIp: '10.0.0.3',
      phone: '081200000160',
      studentId: 'BFA-016',
      now: t0 + 20,
    });
    assert.equal(third.allowed, true);
    assert.ok(typeof third.attemptId === 'number');

    // Attempt #3 fails authentication -> confirmFailure cements lockout
    limiter.confirmFailure({
      phone: '081200000160',
      studentId: 'BFA-016',
      attemptId: third.attemptId,
    });

    // Even replaying third.attemptId in recordSuccess() MUST NOT unlock!
    const replayUnlock = limiter.recordSuccess({
      sourceIp: '10.0.0.3',
      phone: '081200000160',
      studentId: 'BFA-016',
      attemptId: third.attemptId,
      now: t0 + 30,
    });
    assert.equal(replayUnlock, false, 'Replay attemptId yang sudah dikonfirmasi gagal TIDAK boleh membuka lockout');
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.0.0.4', phone: '081200000160', studentId: 'BFA-016', now: t0 + 40 }).allowed,
      false
    );
  });

  await test('B1.3 & B4.1: Race condition — request valid lambat (attempt #2) yang selesai setelah attempt #3 gagal TIDAK membuka lockout', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_000_200_000;

    // Attempt #1 fails
    limiter.recordFailure({ sourceIp: '10.1.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 });
    // Attempt #2 (slow valid request) enters
    const req2 = limiter.checkAndConsume({ sourceIp: '10.1.0.2', phone: '081200000160', studentId: 'BFA-016', now: t0 + 10 });
    // Attempt #3 (fast failing request) enters concurrently and triggers lockout
    const req3 = limiter.checkAndConsume({ sourceIp: '10.1.0.3', phone: '081200000160', studentId: 'BFA-016', now: t0 + 15 });
    // Attempt #4 arrives concurrently -> immediately blocked!
    const req4 = limiter.checkAndConsume({ sourceIp: '10.1.0.4', phone: '081200000160', studentId: 'BFA-016', now: t0 + 16 });
    assert.equal(req4.allowed, false);

    // Attempt #3 fails first and confirms failure
    limiter.confirmFailure({ phone: '081200000160', studentId: 'BFA-016', attemptId: req3.attemptId });

    // Slow Attempt #2 finishes later and calls recordSuccess with its own older attemptId -> MUST NOT unlock!
    const req2Clear = limiter.recordSuccess({
      sourceIp: '10.1.0.2',
      phone: '081200000160',
      studentId: 'BFA-016',
      attemptId: req2.attemptId,
      now: t0 + 50,
    });
    assert.equal(req2Clear, false, 'Request lebih lama yang selesai setelah lockout aktif tidak boleh menghapus lockout');
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.1.0.5', phone: '081200000160', studentId: 'BFA-016', now: t0 + 60 }).allowed,
      false
    );
  });

  await test('B4.2: Dua request valid bersamaan mendekati ambang limit — request ke-4 tetap diblokir, dan sukses attempt ke-N me-reset tentative lock miliknya saja', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_000_300_000;

    // 1 prior typo
    limiter.recordFailure({ sourceIp: '10.2.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 });

    // Two concurrent legitimate requests enter (attempt #2 and #3)
    const req2 = limiter.checkAndConsume({ sourceIp: '10.2.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 + 10 });
    const req3 = limiter.checkAndConsume({ sourceIp: '10.2.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 + 12 });
    assert.equal(req2.allowed, true);
    assert.equal(req3.allowed, true);

    // Concurrent 4th request while #2 and #3 are in flight MUST be blocked (zero concurrency bypass)
    const req4 = limiter.checkAndConsume({ sourceIp: '10.2.0.2', phone: '081200000160', studentId: 'BFA-016', now: t0 + 13 });
    assert.equal(req4.allowed, false);

    // Request #2 succeeds first -> cannot unlock tentative lock owned by #3 while #3 is still unverified
    const clear2 = limiter.recordSuccess({
      sourceIp: '10.2.0.1',
      phone: '081200000160',
      studentId: 'BFA-016',
      attemptId: req2.attemptId,
      now: t0 + 20,
    });
    assert.equal(clear2, false);

    // Request #3 succeeds with its own matching unconfirmed attemptId -> clears tentative lock cleanly
    const clear3 = limiter.recordSuccess({
      sourceIp: '10.2.0.1',
      phone: '081200000160',
      studentId: 'BFA-016',
      attemptId: req3.attemptId,
      now: t0 + 25,
    });
    assert.equal(clear3, true);

    // Account is now usable again, while IP bucket still retains all 3 consumed attempts (never reset by recordSuccess)
    const nextReq = limiter.checkOnly({ sourceIp: '10.2.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 + 30 });
    assert.equal(nextReq.allowed, true);
  });

  await test('B4.4 & B4.5: IP berbeda + identitas sama tetap terkena IDENTITY_LIMIT; IP sama + identitas berbeda independen & terkena IP_LIMIT (recordSuccess tidak mereset IP bucket)', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 4,
    });
    const t0 = 1_700_000_400_000;

    // 1. Different IPs, same actorId + studentId -> hits IDENTITY_LIMIT at 4th attempt
    for (let i = 0; i < 3; i++) {
      assert.equal(
        limiter.checkAndConsume({
          sourceIp: `192.0.2.${i + 1}`,
          actorId: 'parent_uid_alpha',
          studentId: 'BFA-016',
          now: t0 + i * 10,
        }).allowed,
        true
      );
    }
    const idBlocked = limiter.checkAndConsume({
      sourceIp: '192.0.2.99',
      actorId: 'parent_uid_alpha',
      studentId: 'BFA-016',
      now: t0 + 50,
    });
    assert.equal(idBlocked.allowed, false);
    assert.equal(idBlocked.reason, 'IDENTITY_LIMIT');

    // 2. Same IP, different identities -> independent identity buckets, but hits IP_LIMIT at 5th attempt even if recordSuccess called
    const sharedIp = '198.51.100.55';
    for (let i = 1; i <= 4; i++) {
      const r = limiter.checkAndConsume({
        sourceIp: sharedIp,
        phone: `08120000000${i}`,
        studentId: `BFA-10${i}`,
        now: t0 + 100 + i * 10,
      });
      assert.equal(r.allowed, true);
      // Even after successful login, IP bucket MUST NOT be reset
      limiter.recordSuccess({
        sourceIp: sharedIp,
        phone: `08120000000${i}`,
        studentId: `BFA-10${i}`,
        attemptId: r.attemptId,
        now: t0 + 100 + i * 10 + 1,
      });
    }
    const ipBlocked = limiter.checkAndConsume({
      sourceIp: sharedIp,
      phone: '081200000099',
      studentId: 'BFA-199',
      now: t0 + 200,
    });
    assert.equal(ipBlocked.allowed, false);
    assert.equal(ipBlocked.reason, 'IP_LIMIT');
  });

  await test('B4.7 & B4.8: Isolasi akun saudara (phone & actorId), kedaluwarsa lockout alami, serta zero PII mentah pada key', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_000_500_000;

    // Lock BFA-016 on actorId
    limiter.recordFailure({ sourceIp: '10.9.0.1', actorId: 'parent_uid_family1', studentId: 'BFA-016', now: t0 });
    limiter.recordFailure({ sourceIp: '10.9.0.2', actorId: 'parent_uid_family1', studentId: 'BFA-016', now: t0 + 10 });
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.9.0.3', actorId: 'parent_uid_family1', studentId: 'BFA-016', now: t0 + 20 }).allowed,
      false
    );

    // Sibling BFA-017 on SAME actorId MUST remain unlocked and independent
    const sib1 = limiter.checkAndConsume({
      sourceIp: '10.9.0.3',
      actorId: 'parent_uid_family1',
      studentId: 'BFA-017',
      now: t0 + 25,
    });
    assert.equal(sib1.allowed, true, 'Kunci pada BFA-016 tidak boleh mengunci saudara BFA-017');

    // recordSuccess on BFA-017 MUST NOT unlock BFA-016
    limiter.recordSuccess({
      sourceIp: '10.9.0.3',
      actorId: 'parent_uid_family1',
      studentId: 'BFA-017',
      attemptId: sib1.attemptId,
      now: t0 + 30,
    });
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.9.0.4', actorId: 'parent_uid_family1', studentId: 'BFA-016', now: t0 + 35 }).allowed,
      false,
      'recordSuccess pada saudara BFA-017 tidak boleh menghapus lockout BFA-016'
    );

    // Natural expiry after windowMs restores access cleanly
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.9.0.4', actorId: 'parent_uid_family1', studentId: 'BFA-016', now: t0 + 60_001 }).allowed,
      true,
      'Lockout wajib pulih secara otomatis setelah windowMs kedaluwarsa'
    );

    // Also consume a phone-based attempt and verify ZERO raw phone or raw actorId in bucket keys
    limiter.checkAndConsume({ sourceIp: '10.9.0.5', phone: '081200000160', studentId: 'BFA-016', now: t0 + 60_010 });
    for (const key of limiter.buckets.keys()) {
      assert.equal(key.includes('081200000160'), false, 'Key tidak boleh memuat nomor WA lokal mentah');
      assert.equal(key.includes('6281200000160'), false, 'Key tidak boleh memuat nomor WA 62 mentah');
      assert.equal(key.includes('parent_uid_family1'), false, 'Key tidak boleh memuat actorId mentah');
      assert.equal(key.includes('BFA-016'), false, 'Key tidak boleh memuat studentId mentah');
      assert.match(key, /^[a-f0-9]{32}$/, 'Seluruh key bucket wajib berupa hash SHA-256 hex 32 karakter');
    }

    // Verify default config constants are sane & bounded
    assert.ok(DEFAULT_PARENT_LOGIN_RATE_LIMIT.maxIdentityAttempts > 0);
    assert.ok(DEFAULT_PARENT_PASSWORD_RATE_LIMIT.maxIdentityAttempts > 0);
    assert.ok(DEFAULT_PARENT_SWITCH_RATE_LIMIT.maxIdentityAttempts > 0);
  });

  await test('C1.1 (VERIFY-B-M-01): Varian format Student ID ekuivalen ("BFA-016", "016", "16", "0016", "BFA 16", "BFA_16") berbagi tepat 1 bucket identityKey SHA-256 yang sama & lockout tidak dapat dilewati lintas format', () => {
    const equivalentVariants = ['BFA-016', '016', '16', '0016', 'BFA 16', 'BFA_16', 'BFA016', ' bfa-0016 '];
    for (const v of equivalentVariants) {
      assert.equal(
        normalizeStudentIdInput(v),
        'BFA-016',
        `Backend normalizeStudentIdInput("${v}") wajib menghasilkan "BFA-016"`
      );
    }

    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 3,
      maxIpAttempts: 30,
    });
    const t0 = 1_700_000_600_000;

    // 3 percobaan gagal lintas 3 format berbeda & IP berbeda -> harus memicu lockout pada bucket identitas tunggal
    const r1 = limiter.recordFailure({ sourceIp: '203.0.113.1', phone: '081200000160', studentId: 'BFA-016', now: t0 });
    const r2 = limiter.recordFailure({ sourceIp: '203.0.113.2', phone: '081200000160', studentId: '016', now: t0 + 10 });
    const r3 = limiter.recordFailure({ sourceIp: '203.0.113.3', phone: '081200000160', studentId: '16', now: t0 + 20 });
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, true);

    // Hanya boleh ada 2 entri di identityBuckets: 1 identityKey kanonis + 1 groupKey (phoneHash)
    assert.equal(
      limiter.getIdentityBucketSize(),
      2,
      'Seluruh varian ekuivalen wajib masuk ke tepat 1 identityKey (+ 1 groupKey), bukan bucket terpisah'
    );

    // Seluruh varian ekuivalen lainnya WAJIB langsung diblokir IDENTITY_LIMIT & terdeteksi terkunci
    for (const variant of ['BFA-016', '016', '16', '0016', 'BFA 16', 'BFA_16', 'BFA016', ' bfa-0016 ']) {
      const lockState = limiter.isIdentityLocked({ phone: '081200000160', studentId: variant, now: t0 + 30 });
      assert.equal(lockState.locked, true, `isIdentityLocked wajib true untuk varian ekuivalen "${variant}"`);

      const blocked = limiter.checkAndConsume({
        sourceIp: '198.51.100.99',
        phone: '081200000160',
        studentId: variant,
        now: t0 + 40,
      });
      assert.equal(blocked.allowed, false, `Varian "${variant}" tidak boleh melewati lockout aktif "BFA-016"`);
      assert.equal(blocked.reason, 'IDENTITY_LIMIT');
      assert.ok(blocked.retryAfterSeconds >= 1);

      // recordSuccess pada varian ekuivalen juga tidak boleh menghapus lockout aktif
      const cleared = limiter.recordSuccess({
        sourceIp: '198.51.100.99',
        phone: '081200000160',
        studentId: variant,
        now: t0 + 50,
      });
      assert.equal(cleared, false, `recordSuccess("${variant}") tidak boleh menghapus lockout aktif`);
    }

    // Pastikan tidak ada bucket baru yang terbentuk selama seluruh percobaan blokir
    assert.equal(limiter.getIdentityBucketSize(), 2);

    // Privacy check: zero raw phone / studentId di key
    for (const key of limiter.buckets.keys()) {
      assert.equal(key.includes('081200000160'), false);
      assert.equal(key.includes('BFA-016'), false);
      assert.equal(key.includes('016'), false);
      assert.match(key, /^[a-f0-9]{32}$/);
    }
  });

  await test('C1.2 (VERIFY-B-M-01): Student ID berbeda & input invalid tidak pernah tergabung dengan "BFA-016" dan tetap terisolasi', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 30,
    });
    const t0 = 1_700_000_700_000;

    // Kunci BFA-016 lewat format "0016" & "BFA_16" (actorId mode untuk switch-student)
    limiter.recordFailure({ sourceIp: '10.10.0.1', actorId: 'parent_uid_c1', studentId: '0016', now: t0 });
    limiter.recordFailure({ sourceIp: '10.10.0.2', actorId: 'parent_uid_c1', studentId: 'BFA_16', now: t0 + 10 });
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.10.0.3', actorId: 'parent_uid_c1', studentId: 'BFA-016', now: t0 + 20 }).allowed,
      false
    );

    // ID siswa berbeda ("BFA-017", "17", "BFA-160", "BFA-1016") wajib tetap terisolasi & menghasilkan bucket terpisah
    for (const otherId of ['BFA-017', 'BFA-160', 'BFA-1016']) {
      assert.notEqual(normalizeStudentIdInput(otherId), 'BFA-016');
      assert.equal(
        limiter.isIdentityLocked({ actorId: 'parent_uid_c1', studentId: otherId, now: t0 + 25 }).locked,
        false,
        `Siswa berbeda "${otherId}" tidak boleh ikut terkunci`
      );
      assert.equal(
        limiter.checkOnly({ sourceIp: '10.10.0.3', actorId: 'parent_uid_c1', studentId: otherId, now: t0 + 25 }).allowed,
        true
      );
    }

    // "17" dan "BFA-017" berbagi bucket sesama 017, namun tetap terpisah dari 016
    limiter.recordFailure({ sourceIp: '10.10.0.4', actorId: 'parent_uid_c1', studentId: '17', now: t0 + 30 });
    limiter.recordFailure({ sourceIp: '10.10.0.5', actorId: 'parent_uid_c1', studentId: 'BFA 17', now: t0 + 35 });
    assert.equal(
      limiter.isIdentityLocked({ actorId: 'parent_uid_c1', studentId: 'BFA-017', now: t0 + 40 }).locked,
      true
    );

    // Input invalid yang TIDAK dinormalisasi menjadi "BFA-016" oleh backend tetap berbeda dari "BFA-016"
    for (const invalidId of ['BFA-16A', 'ABC-016', 'INVALID-ID', '']) {
      assert.notEqual(normalizeStudentIdInput(invalidId), 'BFA-016');
    }
    // Parent lain (actorId berbeda) pada "BFA-016" tetap 100% terisolasi
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.10.0.6', actorId: 'parent_uid_other', studentId: 'BFA-016', now: t0 + 45 }).allowed,
      true
    );
  });

  await test('D1.1 (VERIFY-B-L-01): Banyak identity unik TIDAK pernah melewati batas maksimum Map; lockout aktif & group lockout tidak pernah tergusur eviction; bucket kedaluwarsa dibersihkan', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 50,
      maxTrackedKeys: 5,
      maxGroupKeys: 5,
      maxLockedKeys: 5,
      maxTentativeKeys: 5,
    });
    const t0 = 1_700_001_000_000;

    // 1. Kunci 1 identity spesifik (081200000001 + BFA-001) & 1 group lockout (081200000002 lewat 2 anak x 2 hit = 4 == groupLimit)
    limiter.recordFailure({ sourceIp: '10.20.0.1', phone: '081200000001', studentId: 'BFA-001', now: t0 });
    limiter.recordFailure({ sourceIp: '10.20.0.2', phone: '081200000001', studentId: 'BFA-001', now: t0 + 1 });
    assert.equal(limiter.isIdentityLocked({ phone: '081200000001', studentId: 'BFA-001', now: t0 + 2 }).locked, true);

    limiter.recordFailure({ sourceIp: '10.20.0.3', phone: '081200000002', studentId: 'BFA-010', now: t0 + 3 });
    limiter.recordFailure({ sourceIp: '10.20.0.4', phone: '081200000002', studentId: 'BFA-010', now: t0 + 4 });
    limiter.recordFailure({ sourceIp: '10.20.0.5', phone: '081200000002', studentId: 'BFA-011', now: t0 + 5 });
    limiter.recordFailure({ sourceIp: '10.20.0.6', phone: '081200000002', studentId: 'BFA-011', now: t0 + 6 });
    // Group 081200000002 sekarang terkunci (4/4)
    assert.equal(limiter.getLockedGroupSize(), 1);
    assert.equal(
      limiter.checkOnly({ sourceIp: '10.20.0.7', phone: '081200000002', studentId: 'BFA-012', now: t0 + 7 }).allowed,
      false,
      'Group lockout 081200000002 wajib memblokir anak ke-3'
    );

    // 2. Banjiri 40 identity exploratory (1 hit masing-masing) dari IP berbeda
    for (let i = 100; i < 140; i++) {
      const res = limiter.checkAndConsume({
        sourceIp: `192.0.2.${i % 250}`,
        phone: `08130000${String(i).padStart(4, '0')}`,
        studentId: `BFA-${i}`,
        now: t0 + 10 + i,
      });
      assert.equal(res.allowed, true, `Exploratory non-locked flood ke-${i} seharusnya menggusur bucket single-hit lain, bukan lockout`);
      assert.ok(limiter.getOnlyIdentityBucketSize() <= 5, 'identityBuckets tidak boleh melebihi maxTrackedKeys (5)');
      assert.ok(limiter.getGroupBucketSize() <= 5, 'groupBuckets tidak boleh melebihi maxGroupKeys (5)');
      assert.ok(limiter.getIpBucketSize() <= 5, 'ipBuckets tidak boleh melebihi maxTrackedKeys (5)');
      assert.ok(limiter.getLockedIdentitySize() <= 5, 'lockedIdentityUntil tidak boleh melebihi maxLockedKeys (5)');
      assert.ok(limiter.getLockedGroupSize() <= 5, 'lockedGroupUntil tidak boleh melebihi maxLockedKeys (5)');
      assert.ok(limiter.getTentativeLockSize() <= 5, 'tentativeLockAttemptId tidak boleh melebihi maxTentativeKeys (5)');
    }

    // 3. Verifikasi lockout aktif & group lockout SAMA SEKALI TIDAK TERGUSUR oleh flood 40 identity!
    assert.equal(
      limiter.isIdentityLocked({ phone: '081200000001', studentId: 'BFA-001', now: t0 + 500 }).locked,
      true,
      'Lockout aktif 081200000001/BFA-001 tidak boleh hilang karena eviction'
    );
    assert.equal(
      limiter.checkAndConsume({ sourceIp: '198.51.100.1', phone: '081200000001', studentId: 'BFA-001', now: t0 + 501 }).allowed,
      false
    );
    assert.equal(
      limiter.checkAndConsume({ sourceIp: '198.51.100.2', phone: '081200000002', studentId: 'BFA-012', now: t0 + 502 }).allowed,
      false,
      'Group lockout 081200000002 tidak boleh dilewati melalui eviction'
    );

    // 4. Setelah windowMs kedaluwarsa, seluruh bucket & lock lama dibersihkan otomatis
    const afterExpiry = t0 + 65_000;
    const postExpiryRes = limiter.checkAndConsume({
      sourceIp: '198.51.100.3',
      phone: '081200000001',
      studentId: 'BFA-001',
      now: afterExpiry,
    });
    assert.equal(postExpiryRes.allowed, true, 'Bucket kedaluwarsa wajib dibersihkan dan membuka akses normal');
    assert.equal(limiter.getLockedIdentitySize(), 0);
    assert.equal(limiter.getLockedGroupSize(), 0);
    assert.equal(limiter.getOnlyIdentityBucketSize(), 1);
  });

  await test('D1.2 (VERIFY-B-L-01): Kapasitas penuh tanpa entry aman menghasilkan fail-closed CAPACITY_LIMIT & attempt in-flight tidak kehilangan state', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 50,
      maxTrackedKeys: 2,
      maxGroupKeys: 10,
      maxLockedKeys: 2,
      maxTentativeKeys: 2,
    });
    const t0 = 1_700_002_000_000;

    // Isi slot 1: locked permanen (BFA-001)
    limiter.recordFailure({ sourceIp: '10.30.0.1', phone: '081211110001', studentId: 'BFA-001', now: t0 });
    limiter.recordFailure({ sourceIp: '10.30.0.2', phone: '081211110001', studentId: 'BFA-001', now: t0 + 1 });

    // Isi slot 2: attempt ke-2 masih IN-FLIGHT (tentative lock pada BFA-002, belum confirmFailure/recordSuccess)
    limiter.recordFailure({ sourceIp: '10.30.0.3', phone: '081211110002', studentId: 'BFA-002', now: t0 + 2 });
    const inFlightReq = limiter.checkAndConsume({
      sourceIp: '10.30.0.4',
      phone: '081211110002',
      studentId: 'BFA-002',
      now: t0 + 3,
    });
    assert.equal(inFlightReq.allowed, true);
    assert.equal(limiter.getTentativeLockSize(), 1);
    assert.equal(limiter.getLockedIdentitySize(), 2);

    // Slot 3 (identity baru BFA-003) saat semua 2 slot terisi lockout/in-flight -> WAJIB FAIL-CLOSED CAPACITY_LIMIT!
    const overflow = limiter.checkAndConsume({
      sourceIp: '10.30.0.5',
      phone: '081211110003',
      studentId: 'BFA-003',
      now: t0 + 4,
    });
    assert.equal(overflow.allowed, false, 'Kapasitas penuh tanpa entry aman wajib fail-closed');
    assert.equal(overflow.reason, 'CAPACITY_LIMIT');
    assert.ok(overflow.retryAfterSeconds >= 1);

    // Pastikan state lockout BFA-001 & in-flight BFA-002 tetap utuh (tidak tergusur)
    assert.equal(limiter.isIdentityLocked({ phone: '081211110001', studentId: 'BFA-001', now: t0 + 5 }).locked, true);
    assert.equal(limiter.getTentativeLockSize(), 1);

    // Request in-flight BFA-002 yang berhasil auth masih memiliki state tentative-nya dan bisa membersihkan diri
    const inFlightCleared = limiter.recordSuccess({
      sourceIp: '10.30.0.4',
      phone: '081211110002',
      studentId: 'BFA-002',
      attemptId: inFlightReq.attemptId,
      now: t0 + 6,
    });
    assert.equal(inFlightCleared, true, 'State in-flight BFA-002 tidak boleh hilang saat terjadi overflow/cleanup');
    assert.equal(limiter.getTentativeLockSize(), 0);
    assert.equal(limiter.getLockedIdentitySize(), 1);

    // Setelah slot 2 bebas, BFA-003 sekarang dapat diproses normal sementara BFA-001 tetap terkunci!
    const afterFree = limiter.checkAndConsume({
      sourceIp: '10.30.0.6',
      phone: '081211110003',
      studentId: 'BFA-003',
      now: t0 + 7,
    });
    assert.equal(afterFree.allowed, true);
    assert.equal(limiter.isIdentityLocked({ phone: '081211110001', studentId: 'BFA-001', now: t0 + 8 }).locked, true);
  });

  await test('D1.3 (VERIFY-B-L-02): confirmFailure() menolak attemptId/identitas tidak cocok dan recordFailure() saat terkunci tidak merusak in-flight attemptId lain', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
    });
    const t0 = 1_700_003_000_000;

    const first = limiter.checkAndConsume({ sourceIp: '10.40.0.1', phone: '081200000160', studentId: 'BFA-016', now: t0 });
    const second = limiter.checkAndConsume({ sourceIp: '10.40.0.2', phone: '081200000160', studentId: 'BFA-016', now: t0 + 5 });
    assert.equal(second.allowed, true);
    assert.equal(limiter.getTentativeLockSize(), 1);

    // confirmFailure dengan attemptId milik request #1, undefined, atau identitas saudara -> WAJIB ditolak (false)
    assert.equal(
      limiter.confirmFailure({ phone: '081200000160', studentId: 'BFA-016', attemptId: first.attemptId }),
      false,
      'attemptId request lain tidak boleh mengonfirmasi tentative lock request #2'
    );
    assert.equal(
      limiter.confirmFailure({ phone: '081200000160', studentId: 'BFA-016', attemptId: undefined }),
      false,
      'confirmFailure tanpa attemptId numerik tidak boleh menghapus tentative lock'
    );
    assert.equal(
      limiter.confirmFailure({ phone: '081200000160', studentId: 'BFA-017', attemptId: second.attemptId }),
      false,
      'Identitas tidak cocok tidak boleh mengonfirmasi tentative lock BFA-016'
    );

    // recordFailure saat identitas sudah terkunci oleh request #2 in-flight tidak boleh menghapus tentative #2
    const blockedFail = limiter.recordFailure({
      sourceIp: '10.40.0.3',
      phone: '081200000160',
      studentId: 'BFA-016',
      now: t0 + 10,
    });
    assert.equal(blockedFail.allowed, false);
    assert.equal(limiter.getTentativeLockSize(), 1, 'Tentative lock in-flight #2 wajib tetap utuh');

    // Baru ketika attemptId #2 sendiri dikonfirmasi gagal -> tentative dihapus dan lockout permanen
    assert.equal(
      limiter.confirmFailure({ phone: '081200000160', studentId: 'BFA-016', attemptId: second.attemptId }),
      true
    );
    assert.equal(limiter.getTentativeLockSize(), 0);
    assert.equal(
      limiter.recordSuccess({
        sourceIp: '10.40.0.2',
        phone: '081200000160',
        studentId: 'BFA-016',
        attemptId: second.attemptId,
        now: t0 + 15,
      }),
      false
    );
  });

  await test('D1.4 (VERIFY-B-L-03): checkAndConsumeIpOnly hanya mengonsumsi ipBuckets, fail-closed saat kapasitas penuh, dan fase 2 skipIpCheck tidak menghitung ganda IP', () => {
    const limiter = new SlidingWindowLoginRateLimiter({
      windowMs: 60_000,
      maxIdentityAttempts: 5,
      maxIpAttempts: 3,
      maxTrackedKeys: 2,
    });
    const t0 = 1_700_004_000_000;

    // 2 request pre-auth + post-auth valid dari IP yang sama -> tepat 2 hit IP (tidak terhitung 4!)
    for (let i = 0; i < 2; i++) {
      const pre = limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50', now: t0 + i * 10 });
      assert.equal(pre.allowed, true);
      const post = limiter.checkAndConsume({
        sourceIp: '203.0.113.50',
        actorId: 'parent_uid_1',
        studentId: 'BFA-016',
        skipIpCheck: true,
        now: t0 + i * 10 + 1,
      });
      assert.equal(post.allowed, true);
    }
    // Hit ke-3 pre-auth (mis. token invalid) masih diizinkan oleh IP limit (3/3), tanpa menyentuh identity bucket baru
    const pre3 = limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50', now: t0 + 30 });
    assert.equal(pre3.allowed, true);
    // Hit ke-4 pre-auth WAJIB diblokir IP_LIMIT!
    const pre4 = limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50', now: t0 + 40 });
    assert.equal(pre4.allowed, false);
    assert.equal(pre4.reason, 'IP_LIMIT');

    // Penuhi slot IP ke-2 (maxTrackedKeys = 2) hingga terkunci juga
    for (let i = 0; i < 3; i++) {
      assert.equal(limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.51', now: t0 + 50 + i }).allowed, true);
    }
    // IP ke-3 saat kedua slot IP terkunci aktif -> WAJIB fail-closed CAPACITY_LIMIT tanpa menggusur IP terkunci
    const ipOverflow = limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.52', now: t0 + 60 });
    assert.equal(ipOverflow.allowed, false);
    assert.equal(ipOverflow.reason, 'CAPACITY_LIMIT');
    // IP pertama tetap terkunci IP_LIMIT
    assert.equal(limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50', now: t0 + 61 }).reason, 'IP_LIMIT');
  });

  console.log(`\n🎉 DEDICATED LOGIN RATE LIMITER SUITE SELESAI: ${passed}/${passed} LULUS.`);
}

runLoginRateLimiterTests().catch((err) => {
  console.error('Dedicated Login Rate Limiter Suite failed:', err);
  process.exit(1);
});
