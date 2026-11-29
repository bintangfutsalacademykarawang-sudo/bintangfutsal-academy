/**
 * BFA HUB — PHASE 3B.7.4 TASK E / STAGE E2.1-R2 (ARCH-OPEN-01)
 * Comprehensive Unit & Invariant Test Suite for `src/server/rateLimitStore.ts`
 *
 * NOTE: All Upstash Redis transport tests run against local deterministic mock fetch handlers.
 * Lua scripts have NOT been executed against a real Redis/Lua 5.1 server in this suite.
 *
 * Covers:
 * - U1: Canonical Student ID, Zero-PII keys/payloads, Redis Cluster `{bfa_parent_auth}` hash-slot, Lua `string.format('%.0f')` & `TIME`.
 * - U2: Sliding window expiry & Retry-After accuracy.
 * - U3 & B-01: CSPRNG 128-bit attemptId, stale-attempt preservation of newer failures, strict idempotency
 *              on replay, confirmed-failed attempt rejection, sibling isolation, and tentative lease auto-cement.
 * - A-02: Sibling reaching groupLimit on valid login cleanly refunds & clears own tentative group lock while keeping sibling hits intact.
 * - E-01: Mandatory >= 32-byte UTF-8 HMAC secret on VERCEL/Redis, rejection of missing/whitespace/weak secrets,
 *         key difference vs plain SHA-256, cross-instance secret divergence, zero secret leakage.
 * - C-01, C-02, G-01..G-04: Strict HTTPS/SSRF URL validation, `redirect: 'error'`, single shared deadline
 *                           across EVALSHA -> NOSCRIPT -> EVAL, strict `^NOSCRIPT\b` matching,
 *                           Upstash confirmFailure/recordSuccess/ping (normal, malformed, timeout), OOM -> CAPACITY_LIMIT.
 * - U5: Ambiguous timeout after atomic Redis commit (no retry consume, N+1 blocked, lease auto-cement).
 * - D-01, D-02: InMemory `confirmFailure` expired-lease parity (`false`), non-destructive `CAPACITY_LIMIT`
 *               without partial eviction, `groupLimit`, `IP_LIMIT`, `skipIpCheck`, and scope isolation.
 * - U6 & F-01..F-03: Full runtime factory matrix (`VERCEL`, `VERCEL_ENV=production|preview`, `NODE_ENV`,
 *                    invalid `BFA_RATE_LIMIT_BACKEND`, `BFA_RATE_LIMIT_TENTATIVE_LEASE_MS` validation).
 */

import assert from 'node:assert/strict';
import {
  InMemoryRateLimitStore,
  UpstashRedisRateLimitStore,
  DistributedLoginRateLimiter,
  FailClosedUnconfiguredRateLimiter,
  createRateLimiterForRuntime,
  resolveRateLimitKeys,
  buildRedisRateLimitKeys,
  extractRedisHashTag,
  assertSameRedisHashSlot,
  clampOperationTimeoutMs,
  parseTentativeLeaseMs,
  validateHmacSecret,
  generateAttemptId,
  validateUpstashRestUrl,
  classifyRedisErrorMessage,
  REDIS_RATE_LIMIT_HASH_TAG,
  RATE_LIMIT_LUA_SCRIPTS,
  RATE_LIMIT_LUA_SHAS,
  type DistributedRateLimitConfig,
} from '../src/server/rateLimitStore';

const TEST_HMAC_SECRET_A = 'bfa_test_hmac_secret_alpha_0123456789abcdef';
const TEST_HMAC_SECRET_B = 'bfa_test_hmac_secret_bravo_fedcba9876543210';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

function makeMockJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function makeMockMalformedResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  } as unknown as Response;
}

async function runDistributedRateLimiterTests() {
  console.log('======================================================================');
  console.log('🛡️ BFA HUB — STAGE E2.1-R2 DISTRIBUTED RATE LIMIT STORE SUITE');
  console.log('======================================================================');

  // ---------------------------------------------------------------------------
  // U1 & A-01: Canonical Student ID, Zero-PII, Hash-Slot & Lua Integer Format
  // ---------------------------------------------------------------------------
  await test('U1.1: Varian format Student ID ekuivalen menghasilkan identityKey identik & zero PII di InMemory/Redis keys', async () => {
    const rawPhone = '0812-0000-0160';
    const rawIp = '203.0.113.77';
    const variants = ['BFA-016', '016', '16', '0016', 'BFA 16', 'BFA_16', 'BFA016', '  bfa-016 '];

    const resolvedList = variants.map((studentId) =>
      resolveRateLimitKeys(
        'parent_login',
        { sourceIp: rawIp, phone: rawPhone, studentId },
        10,
        TEST_HMAC_SECRET_A,
        true
      )
    );
    const firstIdentity = resolvedList[0].identityKey;
    for (const resolved of resolvedList) {
      assert.equal(resolved.identityKey, firstIdentity);
      assert.equal(resolved.identityKey.length, 32);
      assert.equal(resolved.ipKey.length, 32);
      assert.equal(resolved.groupKey.length, 32);
    }

    const distinctIds = ['BFA-017', 'BFA-160', 'BFA-1016', 'BFA-16A', 'ABC-016', ''];
    for (const otherId of distinctIds) {
      const other = resolveRateLimitKeys(
        'parent_login',
        { sourceIp: rawIp, phone: rawPhone, studentId: otherId },
        10,
        TEST_HMAC_SECRET_A,
        true
      );
      assert.notEqual(other.identityKey, firstIdentity, `ID "${otherId}" tidak boleh bertabrakan`);
    }

    const bundle = buildRedisRateLimitKeys('parent_login', resolvedList[0]);
    const allRedisKeys = Object.values(bundle);
    assertSameRedisHashSlot(allRedisKeys);
    for (const k of allRedisKeys) {
      assert.equal(extractRedisHashTag(k), REDIS_RATE_LIMIT_HASH_TAG);
      assert.equal(k.includes('081200000160'), false);
      assert.equal(k.includes('00000160'), false);
      assert.equal(k.includes('BFA-016'), false);
      assert.equal(k.includes(rawIp), false);
      assert.equal(k.includes(TEST_HMAC_SECRET_A), false);
    }

    const memStore = new InMemoryRateLimitStore();
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: memStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 3, maxIpAttempts: 20 },
      hmacSecret: TEST_HMAC_SECRET_A,
    });
    const t0 = 1_700_000_000_000;
    await limiter.checkAndConsume({ sourceIp: rawIp, phone: rawPhone, studentId: '016', now: t0 });
    await limiter.checkAndConsume({ sourceIp: rawIp, phone: rawPhone, studentId: 'BFA 16', now: t0 + 10 });
    await limiter.checkAndConsume({ sourceIp: rawIp, phone: rawPhone, studentId: 'BFA_16', now: t0 + 20 });
    const blocked = await limiter.checkAndConsume({ sourceIp: rawIp, phone: rawPhone, studentId: 'BFA-016', now: t0 + 30 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'IDENTITY_LIMIT');

    const snapshot = memStore.getTrackedKeySnapshot();
    const allMemKeys = [
      ...snapshot.identityKeys,
      ...snapshot.groupKeys,
      ...snapshot.ipKeys,
      ...snapshot.lockedIdentityKeys,
      ...snapshot.lockedGroupKeys,
      ...snapshot.tentativeIdentityKeys,
      ...snapshot.tentativeGroupKeys,
    ];
    assert.ok(allMemKeys.length > 0);
    for (const k of allMemKeys) {
      assert.equal(k.includes('081200000160'), false);
      assert.equal(k.includes('BFA-016'), false);
      assert.equal(k.includes(rawIp), false);
      assert.equal(k.includes(TEST_HMAC_SECRET_A), false);
    }
  });

  await test('U1.2 (A-01): Seluruh 5 Lua scripts memakai Redis TIME, string.format("%.0f") (tanpa tostring timestamp), & payload Upstash bebas PII/secret', async () => {
    for (const [name, script] of Object.entries(RATE_LIMIT_LUA_SCRIPTS)) {
      assert.ok(script.includes("redis.call('TIME')"), `Script ${name} wajib menggunakan Redis TIME`);
      assert.equal(
        script.includes('tostring('),
        false,
        `Script ${name} tidak boleh memakai tostring() pada angka timestamp (wajib string.format('%.0f', ...))`
      );
      assert.ok(script.includes("string.format('%.0f'"), `Script ${name} wajib memakai string.format('%.0f')`);
      assert.equal(RATE_LIMIT_LUA_SHAS[name as keyof typeof RATE_LIMIT_LUA_SHAS].length, 40);
    }

    const secretToken = 'upstash_super_secret_token_do_not_leak_999';
    const capturedBodies: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      assert.equal(init?.redirect, 'error', 'G-01: fetch wajib menyetel redirect: error');
      capturedBodies.push(String(init?.body || ''));
      return makeMockJsonResponse(200, { result: [1, 0, 'OK'] });
    };

    const store = new UpstashRedisRateLimitStore({
      restUrl: 'https://mock-upstash.example.test',
      restToken: secretToken,
      fetchImpl: mockFetch,
    });
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 5, maxIpAttempts: 20 },
      hmacSecret: TEST_HMAC_SECRET_A,
    });

    const res = await limiter.checkAndConsume({
      sourceIp: '198.51.100.42',
      phone: '+62 812-0000-0160',
      studentId: 'BFA-016',
    });
    assert.equal(res.allowed, true);
    assert.equal(capturedBodies.length, 1);
    const body = capturedBodies[0];
    assert.equal(body.includes('81200000160'), false);
    assert.equal(body.includes('BFA-016'), false);
    assert.equal(body.includes('198.51.100.42'), false);
    assert.equal(body.includes(secretToken), false);
    assert.equal(body.includes(TEST_HMAC_SECRET_A), false);
    assert.ok(body.includes(REDIS_RATE_LIMIT_HASH_TAG));
  });

  // ---------------------------------------------------------------------------
  // U2: Sliding Window & Expiry
  // ---------------------------------------------------------------------------
  await test('U2: Sliding window membersihkan hit kedaluwarsa, menghitung Retry-After akurat, dan pulih alami setelah windowMs', async () => {
    const store = new InMemoryRateLimitStore();
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 10_000, maxIdentityAttempts: 3, maxIpAttempts: 5 },
    });
    const t0 = 1_700_000_000_000;

    const a1 = await limiter.checkAndConsume({ sourceIp: '10.0.0.1', phone: '081200000011', studentId: 'BFA-001', now: t0 });
    const a2 = await limiter.checkAndConsume({ sourceIp: '10.0.0.2', phone: '081200000011', studentId: 'BFA-001', now: t0 + 3_000 });
    assert.equal(a1.allowed, true);
    assert.equal(a2.allowed, true);

    const a3 = await limiter.checkAndConsume({ sourceIp: '10.0.0.3', phone: '081200000011', studentId: 'BFA-001', now: t0 + 10_500 });
    assert.equal(a3.allowed, true);

    const a4 = await limiter.checkAndConsume({ sourceIp: '10.0.0.4', phone: '081200000011', studentId: 'BFA-001', now: t0 + 11_000 });
    assert.equal(a4.allowed, true);
    assert.equal(
      await limiter.confirmFailure({
        phone: '081200000011',
        studentId: 'BFA-001',
        attemptId: a4.attemptId,
        now: t0 + 11_100,
      }),
      true
    );

    const blocked = await limiter.checkOnly({ sourceIp: '10.0.0.5', phone: '081200000011', studentId: 'BFA-001', now: t0 + 11_200 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'IDENTITY_LIMIT');
    assert.equal(blocked.retryAfterSeconds, 2);

    const recovered = await limiter.checkOnly({ sourceIp: '10.0.0.5', phone: '081200000011', studentId: 'BFA-001', now: t0 + 13_001 });
    assert.equal(recovered.allowed, true);
  });

  // ---------------------------------------------------------------------------
  // P0 — B-01 & U3: Attempt Ownership, Stale Preservation, Idempotency & Auto-Cement
  // ---------------------------------------------------------------------------
  await test('B-01.1: Attempt lama A1 yang sukses belakangan TIDAK menghapus hit gagal baru A2..A(N-1); batas lockout tetap tepat', async () => {
    const store = new InMemoryRateLimitStore();
    // N = 4 attempts
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 4, maxIpAttempts: 20, tentativeLeaseMs: 5_000 },
    });
    const t0 = 1_700_000_000_000;

    // A1 starts at t0 (slow valid login)
    const a1 = await limiter.checkAndConsume({ sourceIp: '10.10.0.1', phone: '081211110001', studentId: 'BFA-010', now: t0 });
    assert.equal(a1.allowed, true);

    // A2 & A3 arrive later and fail (total 3 hits, NOT locked yet since 3 < 4)
    const a2 = await limiter.checkAndConsume({ sourceIp: '10.10.0.2', phone: '081211110001', studentId: 'BFA-010', now: t0 + 100 });
    const a3 = await limiter.checkAndConsume({ sourceIp: '10.10.0.3', phone: '081211110001', studentId: 'BFA-010', now: t0 + 200 });
    assert.equal(a2.allowed, true);
    assert.equal(a3.allowed, true);
    assert.equal(await limiter.confirmFailure({ phone: '081211110001', studentId: 'BFA-010', attemptId: a2.attemptId, now: t0 + 150 }), true);
    assert.equal(await limiter.confirmFailure({ phone: '081211110001', studentId: 'BFA-010', attemptId: a3.attemptId, now: t0 + 250 }), true);

    // Now slow A1 succeeds at t0 + 300! Must remove ONLY A1 (and <= t0), preserving A2 (t0+100) and A3 (t0+200)!
    const a1Success = await limiter.recordSuccess({
      phone: '081211110001',
      studentId: 'BFA-010',
      attemptId: a1.attemptId,
      now: t0 + 300,
    });
    assert.equal(a1Success, true);

    // 2 more failed attempts (A4, A5) should reach N=4 (A2 + A3 + A4 + A5 = 4) and lock out!
    const a4 = await limiter.checkAndConsume({ sourceIp: '10.10.0.4', phone: '081211110001', studentId: 'BFA-010', now: t0 + 400 });
    assert.equal(a4.allowed, true);
    await limiter.confirmFailure({ phone: '081211110001', studentId: 'BFA-010', attemptId: a4.attemptId, now: t0 + 410 });

    const a5 = await limiter.checkAndConsume({ sourceIp: '10.10.0.5', phone: '081211110001', studentId: 'BFA-010', now: t0 + 500 });
    assert.equal(a5.allowed, true);
    await limiter.confirmFailure({ phone: '081211110001', studentId: 'BFA-010', attemptId: a5.attemptId, now: t0 + 510 });

    // A6 MUST be blocked (proves A2 & A3 were NOT wiped by A1's late recordSuccess!)
    const a6 = await limiter.checkAndConsume({ sourceIp: '10.10.0.6', phone: '081211110001', studentId: 'BFA-010', now: t0 + 600 });
    assert.equal(a6.allowed, false, 'A2 & A3 wajib tetap tercatat sehingga percobaan ke-4 pasca A1 langsung lockout');
    assert.equal(a6.reason, 'IDENTITY_LIMIT');
  });

  await test('B-01.2: Pemanggilan ulang recordSuccess(A1) wajib idempotent (false) & TIDAK menghapus hit gagal baru B1/B2; confirmed-failed tidak bisa jadi sukses', async () => {
    const store = new InMemoryRateLimitStore();
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 3, maxIpAttempts: 20, tentativeLeaseMs: 5_000 },
    });
    const t0 = 1_700_000_000_000;

    // First valid attempt A1 succeeds
    const a1 = await limiter.checkAndConsume({ sourceIp: '10.11.0.1', phone: '081211110002', studentId: 'BFA-011', now: t0 });
    assert.equal(a1.allowed, true);
    assert.equal(
      await limiter.recordSuccess({ phone: '081211110002', studentId: 'BFA-011', attemptId: a1.attemptId, now: t0 + 50 }),
      true
    );

    // Subsequent failed attempts B1 and B2 arrive
    const b1 = await limiter.checkAndConsume({ sourceIp: '10.11.0.2', phone: '081211110002', studentId: 'BFA-011', now: t0 + 100 });
    const b2 = await limiter.checkAndConsume({ sourceIp: '10.11.0.3', phone: '081211110002', studentId: 'BFA-011', now: t0 + 200 });
    assert.equal(b1.allowed, true);
    assert.equal(b2.allowed, true);
    assert.equal(await limiter.confirmFailure({ phone: '081211110002', studentId: 'BFA-011', attemptId: b1.attemptId, now: t0 + 150 }), true);
    assert.equal(await limiter.confirmFailure({ phone: '081211110002', studentId: 'BFA-011', attemptId: b2.attemptId, now: t0 + 250 }), true);

    // Replaying recordSuccess(A1) MUST return false and keep B1 & B2 intact!
    assert.equal(
      await limiter.recordSuccess({ phone: '081211110002', studentId: 'BFA-011', attemptId: a1.attemptId, now: t0 + 300 }),
      false,
      'Pemanggilan ulang recordSuccess(A1) wajib false (idempotent)'
    );

    // Calling recordSuccess on confirmed-failed B1 (even though NOT locked out yet!) MUST return false!
    assert.equal(
      await limiter.recordSuccess({ phone: '081211110002', studentId: 'BFA-011', attemptId: b1.attemptId, now: t0 + 310 }),
      false,
      'Attempt yang sudah dikonfirmasi gagal (B1) TIDAK boleh diselesaikan sebagai sukses'
    );

    // B3 reaches maxIdentityAttempts=3 (B1 + B2 + B3) and locks out -> B4 blocked!
    const b3 = await limiter.checkAndConsume({ sourceIp: '10.11.0.4', phone: '081211110002', studentId: 'BFA-011', now: t0 + 400 });
    assert.equal(b3.allowed, true);
    await limiter.confirmFailure({ phone: '081211110002', studentId: 'BFA-011', attemptId: b3.attemptId, now: t0 + 410 });

    const b4 = await limiter.checkAndConsume({ sourceIp: '10.11.0.5', phone: '081211110002', studentId: 'BFA-011', now: t0 + 500 });
    assert.equal(b4.allowed, false, 'B1 dan B2 wajib tetap utuh sehingga B4 langsung ditolak');
    assert.equal(b4.reason, 'IDENTITY_LIMIT');

    // B-01 Req #10: recordSuccess() MUST NOT delete IP hits
    const ipStore = new InMemoryRateLimitStore();
    const ipLim = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: ipStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 10, maxIpAttempts: 2 },
    });
    const ok1 = await ipLim.checkAndConsume({ sourceIp: '198.51.100.77', phone: '081211110003', studentId: 'BFA-012', now: t0 });
    assert.equal(ok1.allowed, true);
    assert.equal(await ipLim.recordSuccess({ phone: '081211110003', studentId: 'BFA-012', attemptId: ok1.attemptId, now: t0 + 10 }), true);

    const ok2 = await ipLim.checkAndConsume({ sourceIp: '198.51.100.77', phone: '081211110003', studentId: 'BFA-012', now: t0 + 20 });
    assert.equal(ok2.allowed, true);
    assert.equal(await ipLim.recordSuccess({ phone: '081211110003', studentId: 'BFA-012', attemptId: ok2.attemptId, now: t0 + 30 }), true);

    // 3rd attempt from same IP MUST hit IP_LIMIT because recordSuccess never wipes IP hits
    const ipBlocked = await ipLim.checkAndConsume({ sourceIp: '198.51.100.77', phone: '081211110003', studentId: 'BFA-012', now: t0 + 40 });
    assert.equal(ipBlocked.allowed, false, 'recordSuccess() tidak boleh menghapus hit IP bucket');
    assert.equal(ipBlocked.reason, 'IP_LIMIT');
  });

  await test('U3.1 & U3.2: CSPRNG 128-bit attemptId, lockout tidak dibuka attempt lama/replay, dan tentativeLeaseMs auto-cement', async () => {
    const idA = generateAttemptId();
    const idB = generateAttemptId();
    assert.match(idA, /^[0-9a-f]{32}$/);
    assert.notEqual(idA, idB);

    const store = new InMemoryRateLimitStore();
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 3, maxIpAttempts: 20, tentativeLeaseMs: 5_000 },
    });
    const t0 = 1_700_000_000_000;

    const r1 = await limiter.checkAndConsume({ sourceIp: '10.1.0.1', phone: '081200000022', studentId: 'BFA-002', now: t0 });
    const r2 = await limiter.checkAndConsume({ sourceIp: '10.1.0.2', phone: '081200000022', studentId: 'BFA-002', now: t0 + 10 });
    const r3 = await limiter.checkAndConsume({ sourceIp: '10.1.0.3', phone: '081200000022', studentId: 'BFA-002', now: t0 + 20 });
    assert.equal(r1.allowed && r2.allowed && r3.allowed, true);

    // 4th concurrent attempt blocked immediately
    const r4 = await limiter.checkAndConsume({ sourceIp: '10.1.0.4', phone: '081200000022', studentId: 'BFA-002', now: t0 + 25 });
    assert.equal(r4.allowed, false);

    // Older r2 cannot confirmFailure or unlock r3's lockout
    assert.equal(await limiter.confirmFailure({ phone: '081200000022', studentId: 'BFA-002', attemptId: r2.attemptId, now: t0 + 28 }), false);
    assert.equal(await limiter.recordSuccess({ phone: '081200000022', studentId: 'BFA-002', attemptId: r2.attemptId, now: t0 + 30 }), false);

    // Matching r3 confirms failure -> cements lockout; replay confirmFailure -> false; replay recordSuccess -> false
    assert.equal(await limiter.confirmFailure({ phone: '081200000022', studentId: 'BFA-002', attemptId: r3.attemptId, now: t0 + 35 }), true);
    assert.equal(await limiter.confirmFailure({ phone: '081200000022', studentId: 'BFA-002', attemptId: r3.attemptId, now: t0 + 36 }), false);
    assert.equal(await limiter.recordSuccess({ phone: '081200000022', studentId: 'BFA-002', attemptId: r3.attemptId, now: t0 + 40 }), false);
    assert.equal((await limiter.checkOnly({ sourceIp: '10.1.0.5', phone: '081200000022', studentId: 'BFA-002', now: t0 + 50 })).allowed, false);

    // D-01 & U3.2: Tentative lease expiration auto-cements lockout AND confirmFailure after expiry returns false!
    const store2 = new InMemoryRateLimitStore();
    const limiter2 = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: store2,
      config: { windowMs: 60_000, maxIdentityAttempts: 2, maxIpAttempts: 20, tentativeLeaseMs: 4_000 },
    });
    await limiter2.checkAndConsume({ sourceIp: '10.2.0.1', phone: '081200000033', studentId: 'BFA-003', now: t0 });
    const nTh = await limiter2.checkAndConsume({ sourceIp: '10.2.0.2', phone: '081200000033', studentId: 'BFA-003', now: t0 + 100 });
    assert.equal(nTh.allowed, true);

    // After 4s lease expires (t0 + 5000): confirmFailure MUST return false (parity with Redis PX) & recordSuccess MUST return false
    assert.equal(
      await limiter2.confirmFailure({ phone: '081200000033', studentId: 'BFA-003', attemptId: nTh.attemptId, now: t0 + 5_000 }),
      false,
      'D-01: confirmFailure setelah tentative lease kedaluwarsa wajib mengembalikan false'
    );
    assert.equal(
      await limiter2.recordSuccess({ phone: '081200000033', studentId: 'BFA-003', attemptId: nTh.attemptId, now: t0 + 5_100 }),
      false
    );
    assert.equal((await limiter2.checkOnly({ sourceIp: '10.2.0.3', phone: '081200000033', studentId: 'BFA-003', now: t0 + 5_200 })).allowed, false);
  });

  // ---------------------------------------------------------------------------
  // P1 — A-02 & B-01: Sibling Isolation & Group Limit Boundary Valid Login
  // ---------------------------------------------------------------------------
  await test('A-02 & B-01.3: Saudara C mencapai groupLimit lalu berhasil login -> refund hit C & buka group lockout tanpa menghapus hit saudara A/B', async () => {
    const store = new InMemoryRateLimitStore();
    // maxIdentityAttempts = 3 => phone groupLimit = 3 * 2 = 6
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 3, maxIpAttempts: 30, tentativeLeaseMs: 5_000 },
    });
    const t0 = 1_700_000_000_000;
    const parentPhone = '081299990001';

    // Sibling A: 3 failures (locked out, groupHits = 3)
    for (let i = 0; i < 3; i++) {
      const r = await limiter.checkAndConsume({ sourceIp: `10.20.0.${i + 1}`, phone: parentPhone, studentId: 'BFA-101', now: t0 + i * 10 });
      assert.equal(r.allowed, true);
      await limiter.confirmFailure({ phone: parentPhone, studentId: 'BFA-101', attemptId: r.attemptId, now: t0 + i * 10 + 1 });
    }

    // Sibling B: 2 failures (not locked yet, groupHits = 5)
    for (let i = 0; i < 2; i++) {
      const r = await limiter.checkAndConsume({ sourceIp: `10.20.0.${i + 10}`, phone: parentPhone, studentId: 'BFA-102', now: t0 + 100 + i * 10 });
      assert.equal(r.allowed, true);
      await limiter.confirmFailure({ phone: parentPhone, studentId: 'BFA-102', attemptId: r.attemptId, now: t0 + 100 + i * 10 + 1 });
    }

    // Sibling C: 1st try hits groupHits = 6 == groupLimit! Sets tentative group lock.
    const sibC = await limiter.checkAndConsume({ sourceIp: '10.20.0.20', phone: parentPhone, studentId: 'BFA-103', now: t0 + 200 });
    assert.equal(sibC.allowed, true);

    // While Sibling C is in-flight, another sibling D is blocked by tentative group lock
    const sibDWhileInFlight = await limiter.checkAndConsume({ sourceIp: '10.20.0.21', phone: parentPhone, studentId: 'BFA-104', now: t0 + 210 });
    assert.equal(sibDWhileInFlight.allowed, false);
    assert.equal(sibDWhileInFlight.reason, 'IDENTITY_LIMIT');

    // Sibling C SUCCEEDS login! Must refund C's hit (groupHits -> 5 < 6) and release tentative group lock!
    const sibCSuccess = await limiter.recordSuccess({
      phone: parentPhone,
      studentId: 'BFA-103',
      attemptId: sibC.attemptId,
      now: t0 + 220,
    });
    assert.equal(sibCSuccess, true);

    // Sibling A MUST STILL be identity-locked (Sibling C's success did NOT clear Sibling A!)
    assert.equal((await limiter.checkOnly({ sourceIp: '10.20.0.22', phone: parentPhone, studentId: 'BFA-101', now: t0 + 230 })).allowed, false);

    // Sibling B's 2 failures MUST STILL be preserved: 1 more attempt on Sibling B hits identity=3 AND group=6!
    const sibB3 = await limiter.checkAndConsume({ sourceIp: '10.20.0.23', phone: parentPhone, studentId: 'BFA-102', now: t0 + 240 });
    assert.equal(sibB3.allowed, true);
    await limiter.confirmFailure({ phone: parentPhone, studentId: 'BFA-102', attemptId: sibB3.attemptId, now: t0 + 245 });

    // Now groupHits = 6 (cemented by Sibling B's failure) -> Sibling D MUST be blocked!
    const sibDAfterCement = await limiter.checkAndConsume({ sourceIp: '10.20.0.24', phone: parentPhone, studentId: 'BFA-104', now: t0 + 250 });
    assert.equal(sibDAfterCement.allowed, false);
    assert.equal(sibDAfterCement.reason, 'IDENTITY_LIMIT');
  });

  // ---------------------------------------------------------------------------
  // P0 — E-01: Mandatory HMAC Secret on Distributed / Serverless Mode
  // ---------------------------------------------------------------------------
  await test('E-01: HMAC secret wajib >= 32 byte UTF-8 pada VERCEL/Redis; missing/whitespace/pendek fail-closed; key HMAC != SHA-256 polos; beda secret -> beda key', async () => {
    // Validation helper checks
    assert.equal(validateHmacSecret(undefined).valid, false);
    assert.equal(validateHmacSecret('').valid, false);
    assert.equal(validateHmacSecret('                                        ').valid, false, 'Whitespace-only wajib ditolak');
    assert.equal(validateHmacSecret('short_secret_31_bytes_012345678').valid, false, '31 byte wajib ditolak');
    assert.equal(validateHmacSecret('valid_secret_32_bytes_0123456789').valid, true, '32 byte UTF-8 diterima');

    // VERCEL=1 without HMAC secret -> fail-closed
    const vercelNoHmac = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        VERCEL: '1',
        UPSTASH_REDIS_REST_URL: 'https://valid-upstash.example.test',
        UPSTASH_REDIS_REST_TOKEN: 'valid-token',
      },
    });
    assert.ok(vercelNoHmac instanceof FailClosedUnconfiguredRateLimiter);
    assert.equal(vercelNoHmac.diagnosticCode, 'HMAC_SECRET_MISSING_OR_WEAK');
    assert.equal((await vercelNoHmac.checkAndConsumeIpOnly({ sourceIp: '198.51.100.1' })).allowed, false);

    // BFA_RATE_LIMIT_BACKEND=redis without HMAC secret -> fail-closed
    const redisNoHmac = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        BFA_RATE_LIMIT_BACKEND: 'redis',
        UPSTASH_REDIS_REST_URL: 'https://valid-upstash.example.test',
        UPSTASH_REDIS_REST_TOKEN: 'valid-token',
      },
    });
    assert.ok(redisNoHmac instanceof FailClosedUnconfiguredRateLimiter);
    assert.equal(redisNoHmac.diagnosticCode, 'HMAC_SECRET_MISSING_OR_WEAK');

    // Whitespace HMAC secret -> fail-closed
    const whitespaceHmac = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        VERCEL: '1',
        UPSTASH_REDIS_REST_URL: 'https://valid-upstash.example.test',
        UPSTASH_REDIS_REST_TOKEN: 'valid-token',
        BFA_RATE_LIMIT_HMAC_SECRET: '                                    ',
      },
    });
    assert.ok(whitespaceHmac instanceof FailClosedUnconfiguredRateLimiter);
    assert.equal(whitespaceHmac.diagnosticCode, 'HMAC_SECRET_MISSING_OR_WEAK');

    // Short (< 32 bytes) HMAC secret -> fail-closed
    const shortHmac = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        VERCEL: '1',
        UPSTASH_REDIS_REST_URL: 'https://valid-upstash.example.test',
        UPSTASH_REDIS_REST_TOKEN: 'valid-token',
        BFA_RATE_LIMIT_HMAC_SECRET: 'too_short_secret',
      },
    });
    assert.ok(shortHmac instanceof FailClosedUnconfiguredRateLimiter);
    assert.equal(shortHmac.diagnosticCode, 'HMAC_SECRET_MISSING_OR_WEAK');
    assert.equal(shortHmac.diagnosticCode.includes('too_short_secret'), false, 'Secret tidak boleh muncul di diagnosticCode');

    // Direct DistributedLoginRateLimiter construction with Upstash store without HMAC MUST throw
    const mockUpstash = new UpstashRedisRateLimitStore({
      restUrl: 'https://valid-upstash.example.test',
      restToken: 'valid-token',
      fetchImpl: async () => makeMockJsonResponse(200, { result: [1, 0, 'OK'] }),
    });
    assert.throws(
      () => new DistributedLoginRateLimiter({ scope: 'parent_login', store: mockUpstash }),
      /DISTRIBUTED_HMAC_SECRET_REQUIRED/
    );

    // Valid HMAC keys MUST differ from unkeyed SHA-256, and two different secrets produce different keys
    const subject = { sourceIp: '203.0.113.55', phone: '081200000160', studentId: 'BFA-016' };
    const plainKeys = resolveRateLimitKeys('parent_login', subject, 10);
    const hmacKeysA = resolveRateLimitKeys('parent_login', subject, 10, TEST_HMAC_SECRET_A, true);
    const hmacKeysB = resolveRateLimitKeys('parent_login', subject, 10, TEST_HMAC_SECRET_B, true);

    assert.notEqual(hmacKeysA.identityKey, plainKeys.identityKey);
    assert.notEqual(hmacKeysA.groupKey, plainKeys.groupKey);
    assert.notEqual(hmacKeysA.ipKey, plainKeys.ipKey);
    assert.notEqual(hmacKeysA.identityKey, hmacKeysB.identityKey);
    assert.notEqual(hmacKeysA.groupKey, hmacKeysB.groupKey);
    assert.notEqual(hmacKeysA.ipKey, hmacKeysB.ipKey);

    // Equivalent Indonesian phone formats normalize identically under HMAC & never expose raw phone
    const phoneVariant1 = resolveRateLimitKeys(
      'parent_login',
      { sourceIp: '203.0.113.55', phone: '+62 812-0000-0160', studentId: 'BFA-016' },
      10,
      TEST_HMAC_SECRET_A,
      true
    );
    const phoneVariant2 = resolveRateLimitKeys(
      'parent_login',
      { sourceIp: '203.0.113.55', phone: '6281200000160', studentId: '016' },
      10,
      TEST_HMAC_SECRET_A,
      true
    );
    assert.equal(phoneVariant1.identityKey, hmacKeysA.identityKey);
    assert.equal(phoneVariant2.identityKey, hmacKeysA.identityKey);
    assert.equal(phoneVariant1.groupKey, hmacKeysA.groupKey);
    assert.equal(phoneVariant2.groupKey, hmacKeysA.groupKey);

    // Multi-byte UTF-8 secret: 16 two-byte chars = 32 UTF-8 bytes -> valid
    assert.equal(validateHmacSecret('é'.repeat(15)).valid, false, '30 byte UTF-8 wajib ditolak');
    assert.equal(validateHmacSecret('é'.repeat(16)).valid, true, '32 byte UTF-8 diterima');
  });

  // ---------------------------------------------------------------------------
  // P1 — G-01..G-04 & C-01..C-02: Upstash Transport, SSRF, Redirect, Shared Deadline & Methods
  // ---------------------------------------------------------------------------
  await test('G-02 & G-03: Validasi URL SSRF (query/fragment/localhost/127.0.0.1/169.254.169.254/IPv6/path) & deteksi ^NOSCRIPT ketat', () => {
    assert.equal(validateUpstashRestUrl('http://insecure.upstash.io'), null);
    assert.equal(validateUpstashRestUrl('https://user:pass@valid.upstash.io'), null);
    assert.equal(validateUpstashRestUrl('https://valid.upstash.io?foo=bar'), null, 'Query string wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://valid.upstash.io#section'), null, 'Fragment wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://valid.upstash.io/extra/path'), null, 'Path non-root wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://localhost'), null, 'localhost wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://foo.localhost'), null);
    assert.equal(validateUpstashRestUrl('https://127.0.0.1'), null, 'Loopback 127.0.0.1 wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://169.254.169.254'), null, 'Cloud metadata 169.254.169.254 wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://[::1]'), null, 'IPv6 loopback wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://[fe80::1]'), null, 'IPv6 link-local wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://10.0.0.5'), null, 'Private IP wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://metadata.google.internal'), null, 'Internal metadata host wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://safe-region.upstash.io:8443/'), null, 'Port non-443 wajib ditolak');
    assert.equal(validateUpstashRestUrl('https://safe-region.upstash.io/'), 'https://safe-region.upstash.io');

    assert.equal(clampOperationTimeoutMs(undefined), 2000);
    assert.equal(clampOperationTimeoutMs(50), 300);
    assert.equal(clampOperationTimeoutMs(99_999), 5000);

    // G-03: Strict ^NOSCRIPT anchor
    assert.equal(classifyRedisErrorMessage('NOSCRIPT No matching script. Please use EVAL.'), 'NOSCRIPT');
    assert.equal(classifyRedisErrorMessage('ERR something noscript inside'), 'STORE_UNAVAILABLE');
    assert.equal(classifyRedisErrorMessage("OOM command not allowed when used memory > 'maxmemory'."), 'CAPACITY_LIMIT');
  });

  await test('C-01, C-02, G-01, G-03, G-04: redirect:error, shared deadline EVALSHA+EVAL, non-anchored noscript (0 fallback), Upstash confirmFailure/recordSuccess/ping', async () => {
    const baseCfg: Partial<DistributedRateLimitConfig> = {
      windowMs: 60_000,
      maxIdentityAttempts: 5,
      maxIpAttempts: 10,
      operationTimeoutMs: 320,
    };

    // 1. Error containing substring "noscript" (not at start) MUST NOT fallback to EVAL
    let fakeNsCalls = 0;
    const fakeNsLimiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: new UpstashRedisRateLimitStore({
        restUrl: 'https://fake-ns.upstash.test',
        restToken: 'secret-token-ns',
        fetchImpl: async (_url, init) => {
          assert.equal(init?.redirect, 'error');
          fakeNsCalls++;
          return makeMockJsonResponse(200, { error: 'ERR something noscript inside' });
        },
      }),
      config: baseCfg,
      hmacSecret: TEST_HMAC_SECRET_A,
    });
    const fakeNsRes = await fakeNsLimiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.10' });
    assert.equal(fakeNsRes.allowed, false);
    assert.equal(fakeNsRes.reason, 'STORE_UNAVAILABLE');
    assert.equal(fakeNsCalls, 1, 'Substring noscript di tengah error DILARANG memicu fallback EVAL');

    // 2. Shared deadline across EVALSHA (slow NOSCRIPT ~200ms) + EVAL (hangs) MUST abort within ~320ms total (NOT 640ms!)
    const seenCmds: string[] = [];
    const slowNoscriptThenHang: typeof fetch = (_url, init) => {
      assert.equal(init?.redirect, 'error');
      const cmd = JSON.parse(String(init?.body || '[]')) as string[];
      seenCmds.push(cmd[0]);
      if (seenCmds.length === 1) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(makeMockJsonResponse(200, { error: 'NOSCRIPT No matching script. Please use EVAL.' }));
          }, 180);
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted on remaining shared deadline', 'AbortError'));
        });
      });
    };
    const sharedDeadlineLimiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: new UpstashRedisRateLimitStore({
        restUrl: 'https://shared-deadline.upstash.test',
        restToken: 'secret-token-dl',
        operationTimeoutMs: 320,
        fetchImpl: slowNoscriptThenHang,
      }),
      config: baseCfg,
      hmacSecret: TEST_HMAC_SECRET_A,
    });
    const startMs = Date.now();
    const dlRes = await sharedDeadlineLimiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.11' });
    const elapsedMs = Date.now() - startMs;
    assert.equal(dlRes.allowed, false);
    assert.equal(dlRes.reason, 'STORE_UNAVAILABLE');
    assert.deepEqual(seenCmds, ['EVALSHA', 'EVAL']);
    assert.ok(elapsedMs < 550, `Shared deadline EVALSHA+EVAL tidak boleh menggandakan timeout (elapsed=${elapsedMs}ms)`);

    // 3. Upstash confirmFailure, recordSuccess, ping — normal, malformed, and timeout (C-02)
    const makeUpstashLimiter = (fn: typeof fetch, opTimeout = 300) =>
      new DistributedLoginRateLimiter({
        scope: 'parent_login',
        store: new UpstashRedisRateLimitStore({
          restUrl: 'https://methods.upstash.test',
          restToken: 'secret-token-m',
          operationTimeoutMs: opTimeout,
          fetchImpl: fn,
        }),
        config: { ...baseCfg, operationTimeoutMs: opTimeout },
        hmacSecret: TEST_HMAC_SECRET_A,
      });

    // Normal responses
    const okConfirmLimiter = makeUpstashLimiter(async () => makeMockJsonResponse(200, { result: 1 }));
    assert.equal(await okConfirmLimiter.confirmFailure({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), true);
    assert.equal(await okConfirmLimiter.recordSuccess({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), true);

    const okPingLimiter = makeUpstashLimiter(async () => makeMockJsonResponse(200, { result: 'PONG' }));
    assert.equal(await okPingLimiter.ping(), true);

    // Malformed responses (e.g., result: 2 or 'OK' instead of 0/1/'PONG')
    const badConfirmLimiter = makeUpstashLimiter(async () => makeMockJsonResponse(200, { result: 2 }));
    assert.equal(await badConfirmLimiter.confirmFailure({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), false);
    assert.equal(await badConfirmLimiter.recordSuccess({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), false);
    assert.equal(await badConfirmLimiter.ping(), false);

    // Timeouts on confirmFailure, recordSuccess, ping -> must abort cleanly & return false (never throw, 0 retries)
    let cfTimeoutCalls = 0;
    let rsTimeoutCalls = 0;
    let pingTimeoutCalls = 0;
    const hanging = (counter: () => void): typeof fetch => (_url, init) => {
      counter();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    };

    const cfTimeoutLimiter = makeUpstashLimiter(hanging(() => { cfTimeoutCalls++; }), 300);
    assert.equal(await cfTimeoutLimiter.confirmFailure({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), false);
    assert.equal(cfTimeoutCalls, 1);

    const rsTimeoutLimiter = makeUpstashLimiter(hanging(() => { rsTimeoutCalls++; }), 300);
    assert.equal(await rsTimeoutLimiter.recordSuccess({ phone: '081200000099', studentId: 'BFA-099', attemptId: generateAttemptId() }), false);
    assert.equal(rsTimeoutCalls, 1);

    const pingTimeoutLimiter = makeUpstashLimiter(hanging(() => { pingTimeoutCalls++; }), 300);
    assert.equal(await pingTimeoutLimiter.ping(), false);
    assert.equal(pingTimeoutCalls, 1);

    // HTTP 401/500, malformed JSON, malformed tuple, OOM -> CAPACITY_LIMIT, and NOSCRIPT max-1 fallback
    for (const statusCode of [401, 500]) {
      let c = 0;
      const lim = makeUpstashLimiter(async () => { c++; return makeMockJsonResponse(statusCode, { error: 'err' }); });
      const r = await lim.checkAndConsumeIpOnly({ sourceIp: '203.0.113.33' });
      assert.equal(r.allowed, false);
      assert.equal(r.reason, 'STORE_UNAVAILABLE');
      assert.equal(c, 1);
    }
    const badJsonLim = makeUpstashLimiter(async () => makeMockMalformedResponse(200));
    assert.equal((await badJsonLim.checkAndConsumeIpOnly({ sourceIp: '203.0.113.34' })).reason, 'STORE_UNAVAILABLE');

    const badTupleLim = makeUpstashLimiter(async () => makeMockJsonResponse(200, { result: [1, 'bad', 'OK'] }));
    assert.equal((await badTupleLim.checkAndConsumeIpOnly({ sourceIp: '203.0.113.35' })).reason, 'STORE_UNAVAILABLE');

    const oomLim = makeUpstashLimiter(async () =>
      makeMockJsonResponse(200, { error: "OOM command not allowed when used memory > 'maxmemory'." })
    );
    assert.equal((await oomLim.checkAndConsumeIpOnly({ sourceIp: '203.0.113.36' })).reason, 'CAPACITY_LIMIT');

    let persistentNs = 0;
    const nsFailLim = makeUpstashLimiter(async () => {
      persistentNs++;
      return makeMockJsonResponse(200, { error: 'NOSCRIPT persistent' });
    });
    assert.equal((await nsFailLim.checkAndConsumeIpOnly({ sourceIp: '203.0.113.37' })).reason, 'STORE_UNAVAILABLE');
    assert.equal(persistentNs, 2);
  });

  // ---------------------------------------------------------------------------
  // U5: Ambiguous Timeout After Atomic Redis Commit
  // ---------------------------------------------------------------------------
  await test('U5: Ambiguous timeout setelah Redis commit -> fail-closed tanpa retry, N+1 diblokir, confirmFailure/recordSuccess timeout aman & lease auto-cement', async () => {
    const backingStore = new InMemoryRateLimitStore();
    let simulatedClockMs = 1_700_000_000_000;
    const sharedConfig: DistributedRateLimitConfig = {
      windowMs: 60_000,
      maxIdentityAttempts: 2,
      maxIpAttempts: 20,
      tentativeLeaseMs: 4_000,
      operationTimeoutMs: 300,
      maxTrackedKeys: 5000,
      maxGroupKeys: 5000,
      maxLockedKeys: 5000,
      maxTentativeKeys: 5000,
      sweepIntervalMs: 60_000,
    };

    let fetchCount = 0;
    let dropSecondConsume = true;
    const resolvedForUser = resolveRateLimitKeys(
      'parent_login',
      { sourceIp: '198.51.100.9', phone: '081200000055', studentId: 'BFA-005' },
      sharedConfig.maxIdentityAttempts,
      TEST_HMAC_SECRET_A,
      true
    );

    const ambiguousFetch: typeof fetch = async (_url, init) => {
      fetchCount++;
      const cmd = JSON.parse(String(init?.body || '[]')) as Array<string | number>;
      const opSha = String(cmd[1]);

      if (opSha === RATE_LIMIT_LUA_SHAS.consumeSubject) {
        const attemptIdArg = String(cmd[cmd.length - 2]);
        const serverResult = await backingStore.consumeSubject({
          keys: resolvedForUser,
          attemptId: attemptIdArg,
          skipIpCheck: false,
          config: sharedConfig,
          nowOverrideMs: simulatedClockMs,
        });
        if (fetchCount === 2 && dropSecondConsume) {
          dropSecondConsume = false;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Response timed out after commit', 'AbortError'));
            });
          });
        }
        const tuple = serverResult.allowed
          ? [1, 0, 'OK']
          : [0, serverResult.retryAfterSeconds, serverResult.reason];
        return makeMockJsonResponse(200, { result: tuple });
      }

      if (opSha === RATE_LIMIT_LUA_SHAS.checkOnly) {
        const check = await backingStore.checkOnly({
          keys: resolvedForUser,
          skipIpCheck: false,
          config: sharedConfig,
          nowOverrideMs: simulatedClockMs,
        });
        const tuple = check.allowed ? [1, 0, 'OK'] : [0, check.retryAfterSeconds, check.reason];
        return makeMockJsonResponse(200, { result: tuple });
      }

      throw new Error(`Unexpected command in U5 mock: ${opSha}`);
    };

    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: new UpstashRedisRateLimitStore({
        restUrl: 'https://ambiguous.upstash.test',
        restToken: 'secret-token-u5',
        operationTimeoutMs: 300,
        fetchImpl: ambiguousFetch,
      }),
      config: sharedConfig,
      hmacSecret: TEST_HMAC_SECRET_A,
    });

    const first = await limiter.checkAndConsume({ sourceIp: '198.51.100.9', phone: '081200000055', studentId: 'BFA-005' });
    assert.equal(first.allowed, true);
    assert.equal(fetchCount, 1);

    simulatedClockMs += 500;
    const second = await limiter.checkAndConsume({ sourceIp: '198.51.100.9', phone: '081200000055', studentId: 'BFA-005' });
    assert.equal(second.allowed, false);
    assert.equal(second.reason, 'STORE_UNAVAILABLE');
    assert.equal(fetchCount, 2, 'Tidak boleh ada retry consume setelah timeout ambigu');

    simulatedClockMs += 500;
    const third = await limiter.checkAndConsume({ sourceIp: '198.51.100.9', phone: '081200000055', studentId: 'BFA-005' });
    assert.equal(third.allowed, false);
    assert.equal(third.reason, 'IDENTITY_LIMIT');

    simulatedClockMs += 5_000;
    const afterLease = await limiter.checkOnly({ sourceIp: '198.51.100.9', phone: '081200000055', studentId: 'BFA-005' });
    assert.equal(afterLease.allowed, false);
    assert.equal(afterLease.reason, 'IDENTITY_LIMIT');

    // C-02 invariant: confirmFailure / recordSuccess timeout while account is tentatively locked MUST NOT unlock lockout & lease auto-cements!
    const backing2 = new InMemoryRateLimitStore();
    let clock2 = 1_700_000_000_000;
    let forceTimeoutOnNextResolve = false;
    const user2 = resolveRateLimitKeys(
      'parent_login',
      { sourceIp: '198.51.100.12', phone: '081200000056', studentId: 'BFA-006' },
      sharedConfig.maxIdentityAttempts,
      TEST_HMAC_SECRET_A,
      true
    );
    const resolveTimeoutFetch: typeof fetch = async (_url, init) => {
      const cmd = JSON.parse(String(init?.body || '[]')) as Array<string | number>;
      const opSha = String(cmd[1]);
      if (opSha === RATE_LIMIT_LUA_SHAS.consumeSubject) {
        const attemptIdArg = String(cmd[cmd.length - 2]);
        const r = await backing2.consumeSubject({
          keys: user2,
          attemptId: attemptIdArg,
          skipIpCheck: false,
          config: sharedConfig,
          nowOverrideMs: clock2,
        });
        return makeMockJsonResponse(200, { result: r.allowed ? [1, 0, 'OK'] : [0, r.retryAfterSeconds, r.reason] });
      }
      if (opSha === RATE_LIMIT_LUA_SHAS.checkOnly) {
        const r = await backing2.checkOnly({
          keys: user2,
          skipIpCheck: false,
          config: sharedConfig,
          nowOverrideMs: clock2,
        });
        return makeMockJsonResponse(200, { result: r.allowed ? [1, 0, 'OK'] : [0, r.retryAfterSeconds, r.reason] });
      }
      if (forceTimeoutOnNextResolve && (opSha === RATE_LIMIT_LUA_SHAS.confirmFailure || opSha === RATE_LIMIT_LUA_SHAS.recordSuccess)) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Resolve timed out', 'AbortError')));
        });
      }
      throw new Error(`Unexpected op: ${opSha}`);
    };
    const lim2 = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: new UpstashRedisRateLimitStore({
        restUrl: 'https://resolve-timeout.upstash.test',
        restToken: 'secret-token-u5b',
        operationTimeoutMs: 300,
        fetchImpl: resolveTimeoutFetch,
      }),
      config: sharedConfig,
      hmacSecret: TEST_HMAC_SECRET_A,
    });
    const u2a1 = await lim2.checkAndConsume({ sourceIp: '198.51.100.12', phone: '081200000056', studentId: 'BFA-006' });
    assert.equal(u2a1.allowed, true);
    clock2 += 100;
    const u2a2 = await lim2.checkAndConsume({ sourceIp: '198.51.100.12', phone: '081200000056', studentId: 'BFA-006' });
    assert.equal(u2a2.allowed, true);

    forceTimeoutOnNextResolve = true;
    assert.equal(await lim2.confirmFailure({ phone: '081200000056', studentId: 'BFA-006', attemptId: u2a2.attemptId }), false);
    assert.equal(await lim2.recordSuccess({ phone: '081200000056', studentId: 'BFA-006', attemptId: u2a2.attemptId }), false);

    // Lockout MUST still be active both immediately and after tentativeLeaseMs expires (auto-cemented)
    assert.equal((await lim2.checkOnly({ sourceIp: '198.51.100.12', phone: '081200000056', studentId: 'BFA-006' })).allowed, false);
    clock2 += 5_000;
    assert.equal((await lim2.checkOnly({ sourceIp: '198.51.100.12', phone: '081200000056', studentId: 'BFA-006' })).allowed, false);
  });

  // ---------------------------------------------------------------------------
  // P1 — D-02 & H: InMemory CAPACITY_LIMIT (No Partial Eviction), IP_LIMIT, skipIpCheck & Scope Isolation
  // ---------------------------------------------------------------------------
  await test('D-02: CAPACITY_LIMIT tidak menggusur lockout aktif & tidak menyebabkan partial eviction pada bucket lain', async () => {
    const store = new InMemoryRateLimitStore();
    // identityBuckets cap = 2, ipBuckets cap = 1 (so ipBuckets fills first while identity has 1 unprotected entry!)
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: {
        windowMs: 60_000,
        maxIdentityAttempts: 2,
        maxIpAttempts: 2,
        maxTrackedKeys: 2,
        maxGroupKeys: 2,
        maxLockedKeys: 2,
        maxTentativeKeys: 2,
      },
    });
    const t0 = 1_700_000_000_000;

    // Fill ipBuckets with 2 protected full IPs (each hit maxIpAttempts=2)
    // IP-A: 1 hit on User-1, 1 hit on User-2 -> IP-A protected (2/2), identityBuckets has User-1 (unprotected 1/2) & User-2 (unprotected 1/2)
    await limiter.checkAndConsume({ sourceIp: '198.51.100.1', phone: '081230000001', studentId: 'BFA-301', now: t0 });
    await limiter.checkAndConsume({ sourceIp: '198.51.100.1', phone: '081230000002', studentId: 'BFA-302', now: t0 + 10 });

    // IP-B: 2 hits on User-1? Wait: make User-1 hit #2 from IP-B (locks User-1!) and User-2 hit #2 from IP-B (locks User-2!)
    // Better: fill IP-B via consumeIpOnly (protected 2/2) so identityBuckets still holds unprotected User-1 & User-2!
    await limiter.checkAndConsumeIpOnly({ sourceIp: '198.51.100.2', now: t0 + 20 });
    await limiter.checkAndConsumeIpOnly({ sourceIp: '198.51.100.2', now: t0 + 30 });

    const beforeSnap = store.getTrackedKeySnapshot();
    assert.equal(beforeSnap.identityKeys.length, 2, 'identityBuckets memiliki 2 entri aktif tak terkunci');
    assert.equal(beforeSnap.ipKeys.length, 2, 'ipBuckets penuh oleh 2 IP terlindungi');

    // New request from IP-C for User-3: identityBuckets WOULD have evicted User-1 if destructive,
    // BUT ipBuckets cannot accept IP-C -> MUST return CAPACITY_LIMIT WITHOUT evicting User-1 or User-2!
    const capRes = await limiter.checkAndConsume({
      sourceIp: '198.51.100.3',
      phone: '081230000003',
      studentId: 'BFA-303',
      now: t0 + 40,
    });
    assert.equal(capRes.allowed, false);
    assert.equal(capRes.reason, 'CAPACITY_LIMIT');

    const afterSnap = store.getTrackedKeySnapshot();
    assert.deepEqual(
      afterSnap.identityKeys,
      beforeSnap.identityKeys,
      'D-02: Kegagalan kapasitas ipBuckets TIDAK boleh meninggalkan partial eviction pada identityBuckets'
    );
    assert.deepEqual(afterSnap.groupKeys, beforeSnap.groupKeys);

    // Also verify active lockouts are NEVER evicted when identityBuckets is full of locked accounts
    const lockStore = new InMemoryRateLimitStore();
    const lockLimiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: lockStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 1, maxIpAttempts: 20, maxTrackedKeys: 1, maxLockedKeys: 1 },
    });
    const firstLock = await lockLimiter.checkAndConsume({ sourceIp: '10.30.0.1', phone: '081230000099', studentId: 'BFA-399', now: t0 });
    assert.equal(firstLock.allowed, true);
    await lockLimiter.confirmFailure({ phone: '081230000099', studentId: 'BFA-399', attemptId: firstLock.attemptId, now: t0 + 1 });

    const blockedByCap = await lockLimiter.checkAndConsume({ sourceIp: '10.30.0.2', phone: '081230000098', studentId: 'BFA-398', now: t0 + 5 });
    assert.equal(blockedByCap.allowed, false);
    assert.equal(blockedByCap.reason, 'CAPACITY_LIMIT');
    // Original locked user MUST still be locked
    assert.equal((await lockLimiter.checkOnly({ sourceIp: '10.30.0.3', phone: '081230000099', studentId: 'BFA-399', now: t0 + 10 })).allowed, false);
  });

  await test('H: InMemory IP_LIMIT, skipIpCheck (tanpa hitung ganda IP), dan isolasi antar-scope (login/password/switch)', async () => {
    const sharedStore = new InMemoryRateLimitStore();
    const loginLim = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: sharedStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 10, maxIpAttempts: 2 },
    });
    const switchLim = new DistributedLoginRateLimiter({
      scope: 'parent_switch',
      store: sharedStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 10, maxIpAttempts: 2 },
    });
    const pwLim = new DistributedLoginRateLimiter({
      scope: 'parent_password',
      store: sharedStore,
      config: { windowMs: 60_000, maxIdentityAttempts: 10, maxIpAttempts: 2 },
    });
    const t0 = 1_700_000_000_000;
    const ip = '198.51.100.88';

    // 2-phase flow on switchLim: Phase 1 (consumeIpOnly) + Phase 2 (skipIpCheck: true) -> counts IP ONCE per request!
    assert.equal((await switchLim.checkAndConsumeIpOnly({ sourceIp: ip, now: t0 })).allowed, true);
    assert.equal((await switchLim.checkAndConsume({ sourceIp: ip, actorId: 'parent_1', studentId: 'BFA-001', skipIpCheck: true, now: t0 + 1 })).allowed, true);

    assert.equal((await switchLim.checkAndConsumeIpOnly({ sourceIp: ip, now: t0 + 10 })).allowed, true);
    assert.equal((await switchLim.checkAndConsume({ sourceIp: ip, actorId: 'parent_2', studentId: 'BFA-002', skipIpCheck: true, now: t0 + 11 })).allowed, true);

    // 3rd request on switchLim hits IP_LIMIT at Phase 1
    const thirdSwitch = await switchLim.checkAndConsumeIpOnly({ sourceIp: ip, now: t0 + 20 });
    assert.equal(thirdSwitch.allowed, false);
    assert.equal(thirdSwitch.reason, 'IP_LIMIT');

    // Scope isolation: loginLim and pwLim on the SAME sharedStore MUST NOT be blocked by switchLim's IP_LIMIT
    assert.equal((await loginLim.checkAndConsumeIpOnly({ sourceIp: ip, now: t0 + 25 })).allowed, true);
    assert.equal((await pwLim.checkAndConsumeIpOnly({ sourceIp: ip, now: t0 + 26 })).allowed, true);
  });

  // ---------------------------------------------------------------------------
  // U6 & F-01..F-03: Full Runtime Factory Matrix
  // ---------------------------------------------------------------------------
  await test('U6 & F-01..F-03: Matrix factory — invalid backend, VERCEL_ENV=production|preview tanpa VERCEL=1, tentative lease env validation, zero Map fallback', async () => {
    // F-01: Invalid backend strings MUST fail closed across ALL environments (even NODE_ENV=test!)
    for (const badBackend of ['typo', 'disabled', 'none', 'noop', 'rediss', 'mem']) {
      for (const envCase of [
        { NODE_ENV: 'test', BFA_RATE_LIMIT_BACKEND: badBackend },
        {
          VERCEL: '1',
          BFA_RATE_LIMIT_BACKEND: badBackend,
          UPSTASH_REDIS_REST_URL: 'https://valid.upstash.test',
          UPSTASH_REDIS_REST_TOKEN: 'tok',
          BFA_RATE_LIMIT_HMAC_SECRET: TEST_HMAC_SECRET_A,
        },
        {
          NODE_ENV: 'development',
          BFA_RATE_LIMIT_BACKEND: badBackend,
          UPSTASH_REDIS_REST_URL: 'https://valid.upstash.test',
          UPSTASH_REDIS_REST_TOKEN: 'tok',
          BFA_RATE_LIMIT_HMAC_SECRET: TEST_HMAC_SECRET_A,
        },
      ]) {
        const lim = createRateLimiterForRuntime({ scope: 'parent_login', env: envCase });
        assert.ok(lim instanceof FailClosedUnconfiguredRateLimiter, `Backend "${badBackend}" wajib fail-closed`);
        assert.equal(lim.diagnosticCode, 'INVALID_RATE_LIMIT_BACKEND_CONFIG');
        assert.equal((await lim.checkAndConsumeIpOnly({ sourceIp: '127.0.0.1' })).allowed, false);
      }
    }

    // F-02: VERCEL_ENV=production or preview WITHOUT VERCEL=1 MUST still forbid memory & require Redis + HMAC
    for (const vEnv of ['production', 'preview']) {
      const noCreds = createRateLimiterForRuntime({
        scope: 'parent_login',
        env: { VERCEL_ENV: vEnv, NODE_ENV: 'test' },
      });
      assert.ok(noCreds instanceof FailClosedUnconfiguredRateLimiter, `VERCEL_ENV=${vEnv} tanpa kredensial wajib fail-closed`);

      const memBlocked = createRateLimiterForRuntime({
        scope: 'parent_password',
        env: {
          VERCEL_ENV: vEnv,
          BFA_RATE_LIMIT_BACKEND: 'memory',
          BFA_ALLOW_LOCAL_MEMORY_RATE_LIMIT: 'true',
        },
        allowExplicitLocalMemory: true,
      });
      assert.ok(memBlocked instanceof FailClosedUnconfiguredRateLimiter);
      assert.equal(memBlocked.diagnosticCode, 'MEMORY_BACKEND_FORBIDDEN_ON_VERCEL');

      const validDeploy = createRateLimiterForRuntime({
        scope: 'parent_switch',
        env: {
          VERCEL_ENV: vEnv,
          UPSTASH_REDIS_REST_URL: 'https://deploy.upstash.test',
          UPSTASH_REDIS_REST_TOKEN: 'deploy-token',
          BFA_RATE_LIMIT_HMAC_SECRET: TEST_HMAC_SECRET_A,
        },
        fetchImpl: async () => makeMockJsonResponse(200, { result: [1, 0, 'OK'] }),
      });
      assert.equal(validDeploy.backendName, 'upstash-redis');
      assert.equal((await validDeploy.checkAndConsumeIpOnly({ sourceIp: '203.0.113.99' })).allowed, true);
    }

    // F-03: BFA_RATE_LIMIT_TENTATIVE_LEASE_MS validation
    assert.equal(parseTentativeLeaseMs('NaN', 60_000).valid, false);
    assert.equal(parseTentativeLeaseMs('Infinity', 60_000).valid, false);
    assert.equal(parseTentativeLeaseMs('-Infinity', 60_000).valid, false);
    assert.equal(parseTentativeLeaseMs('-5000', 60_000).valid, false);
    assert.equal(parseTentativeLeaseMs('0', 60_000).valid, false);
    assert.equal(parseTentativeLeaseMs('30s', 60_000).valid, false);
    const validLease = parseTentativeLeaseMs('15000', 60_000);
    assert.equal(validLease.valid, true);
    if (validLease.valid) assert.equal(validLease.leaseMs, 15_000);
    const clampedHigh = parseTentativeLeaseMs('999999', 60_000);
    assert.equal(clampedHigh.valid, true);
    if (clampedHigh.valid) assert.equal(clampedHigh.leaseMs, 60_000);
    const clampedLow = parseTentativeLeaseMs('250', 60_000);
    assert.equal(clampedLow.valid, true);
    if (clampedLow.valid) assert.equal(clampedLow.leaseMs, 1_000);

    for (const badLease of ['NaN', 'Infinity', '-100', '0', 'abc']) {
      const badLeaseLim = createRateLimiterForRuntime({
        scope: 'parent_login',
        env: { NODE_ENV: 'test', BFA_RATE_LIMIT_TENTATIVE_LEASE_MS: badLease },
      });
      assert.ok(badLeaseLim instanceof FailClosedUnconfiguredRateLimiter, `Lease "${badLease}" wajib fail-closed`);
      assert.equal(badLeaseLim.diagnosticCode, 'INVALID_TENTATIVE_LEASE_CONFIG');
    }

    // VERCEL=1 with valid Redis + HMAC: runtime store error NEVER falls back to Map
    let failCalls = 0;
    const vercelRedisDown = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        VERCEL: '1',
        NODE_ENV: 'production',
        UPSTASH_REDIS_REST_URL: 'https://down.upstash.test',
        UPSTASH_REDIS_REST_TOKEN: 'tok',
        BFA_RATE_LIMIT_HMAC_SECRET: TEST_HMAC_SECRET_A,
        BFA_RATE_LIMIT_TENTATIVE_LEASE_MS: '20000',
      },
      fetchImpl: async () => {
        failCalls++;
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(vercelRedisDown.backendName, 'upstash-redis');
    assert.equal((await vercelRedisDown.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50' })).reason, 'STORE_UNAVAILABLE');
    assert.equal((await vercelRedisDown.checkAndConsumeIpOnly({ sourceIp: '203.0.113.50' })).reason, 'STORE_UNAVAILABLE');
    assert.equal(failCalls, 2);

    // Local non-test explicit opt-in vs implicit fail-closed
    const localImplicit = createRateLimiterForRuntime({ scope: 'parent_login', env: { NODE_ENV: 'development' } });
    assert.ok(localImplicit instanceof FailClosedUnconfiguredRateLimiter);

    const localExplicit = createRateLimiterForRuntime({
      scope: 'parent_login',
      env: {
        NODE_ENV: 'development',
        BFA_RATE_LIMIT_BACKEND: 'memory',
        BFA_ALLOW_LOCAL_MEMORY_RATE_LIMIT: 'true',
      },
    });
    assert.equal(localExplicit.backendName, 'in-memory');
    assert.equal((await localExplicit.checkAndConsumeIpOnly({ sourceIp: '127.0.0.1' })).allowed, true);
  });

  // ---------------------------------------------------------------------------
  // E2.2 (E2.1-R3 Required Edge-Case Tests): Same-ms concurrency, redirect:error TypeError, deadline exhausted before EVAL
  // ---------------------------------------------------------------------------
  await test('E2.2-EC1: Same-millisecond concurrent hit preservation (A1 gagal pada t0, A2 sukses pada t0 -> A1 tetap utuh & hanya A2 terhapus)', async () => {
    // Subcase A: A1 gagal dikonfirmasi pada t0, lalu A2 sukses pada t0 yang persis sama
    const storeA = new InMemoryRateLimitStore();
    const limiterA = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: storeA,
      config: { windowMs: 60_000, maxIdentityAttempts: 2, maxIpAttempts: 20 },
    });
    const t0 = 1_700_005_000_000;
    const a1 = await limiterA.checkAndConsume({
      sourceIp: '198.51.100.10',
      phone: '081288881111',
      studentId: 'BFA-410',
      now: t0,
    });
    const a2 = await limiterA.checkAndConsume({
      sourceIp: '198.51.100.11',
      phone: '081288881111',
      studentId: 'BFA-410',
      now: t0,
    });
    assert.equal(a1.allowed, true);
    assert.equal(a2.allowed, true);
    assert.notEqual(a1.attemptId, a2.attemptId);

    // A1 dikonfirmasi gagal pada exact t0
    await limiterA.confirmFailure({
      phone: '081288881111',
      studentId: 'BFA-410',
      attemptId: a1.attemptId,
      now: t0,
    });
    // A2 berhasil pada exact t0 yang sama -> hanya A2 terhapus, A1 WAJIB tetap dipertahankan!
    const a2Resolved = await limiterA.recordSuccess({
      phone: '081288881111',
      studentId: 'BFA-410',
      attemptId: a2.attemptId,
      now: t0,
    });
    assert.equal(a2Resolved, true);
    // Replay A2 pada exact t0 wajib idempotent (false) dan tidak boleh menghapus A1
    const a2Replay = await limiterA.recordSuccess({
      phone: '081288881111',
      studentId: 'BFA-410',
      attemptId: a2.attemptId,
      now: t0,
    });
    assert.equal(a2Replay, false);

    // Karena A1 (1 hit) tetap utuh, hanya 1 hit gagal lagi (A3) sudah mencapai maxIdentityAttempts=2 -> lockout!
    const a3 = await limiterA.checkAndConsume({
      sourceIp: '198.51.100.12',
      phone: '081288881111',
      studentId: 'BFA-410',
      now: t0 + 1,
    });
    assert.equal(a3.allowed, true);
    await limiterA.confirmFailure({
      phone: '081288881111',
      studentId: 'BFA-410',
      attemptId: a3.attemptId,
      now: t0 + 1,
    });
    const a4 = await limiterA.checkAndConsume({
      sourceIp: '198.51.100.13',
      phone: '081288881111',
      studentId: 'BFA-410',
      now: t0 + 2,
    });
    assert.equal(a4.allowed, false, 'A1 pada exact t0 wajib tetap tersimpan sehingga A1 + A3 memicu lockout');
    assert.equal(a4.reason, 'IDENTITY_LIMIT');

    // Subcase B: A2 sukses pada exact t0 SEBELUM A1 selesai gagal pada exact t0 -> A1 tetap utuh!
    const storeB = new InMemoryRateLimitStore();
    const limiterB = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store: storeB,
      config: { windowMs: 60_000, maxIdentityAttempts: 2, maxIpAttempts: 20 },
    });
    const b1 = await limiterB.checkAndConsume({
      sourceIp: '198.51.100.20',
      phone: '081288882222',
      studentId: 'BFA-411',
      now: t0,
    });
    const b2 = await limiterB.checkAndConsume({
      sourceIp: '198.51.100.21',
      phone: '081288882222',
      studentId: 'BFA-411',
      now: t0,
    });
    assert.equal(
      await limiterB.recordSuccess({
        phone: '081288882222',
        studentId: 'BFA-411',
        attemptId: b2.attemptId,
        now: t0,
      }),
      true
    );
    await limiterB.confirmFailure({
      phone: '081288882222',
      studentId: 'BFA-411',
      attemptId: b1.attemptId,
      now: t0,
    });
    // 1 hit gagal lagi (B3) wajib memicu lockout karena B1 tidak pernah terhapus oleh B2
    const b3 = await limiterB.checkAndConsume({
      sourceIp: '198.51.100.22',
      phone: '081288882222',
      studentId: 'BFA-411',
      now: t0 + 1,
    });
    assert.equal(b3.allowed, true);
    await limiterB.confirmFailure({
      phone: '081288882222',
      studentId: 'BFA-411',
      attemptId: b3.attemptId,
      now: t0 + 1,
    });
    const b4 = await limiterB.checkAndConsume({
      sourceIp: '198.51.100.23',
      phone: '081288882222',
      studentId: 'BFA-411',
      now: t0 + 2,
    });
    assert.equal(b4.allowed, false);
    assert.equal(b4.reason, 'IDENTITY_LIMIT');
  });

  await test('E2.2-EC2: Mock fetch melempar TypeError simulasi redirect:error (HTTP 302) -> fail-closed STORE_UNAVAILABLE tanpa retry', async () => {
    let fetchCalls = 0;
    const seenRedirectModes: Array<RequestRedirect | undefined> = [];
    const redirectRejectFetch: typeof fetch = async (_input, init) => {
      fetchCalls++;
      seenRedirectModes.push(init?.redirect);
      assert.equal(init?.redirect, 'error', 'UpstashRedisRateLimitStore wajib selalu mengirim redirect: error');
      throw new TypeError('Failed to fetch: unexpected HTTP 302 redirect when redirect mode is error');
    };

    const store = new UpstashRedisRateLimitStore({
      restUrl: 'https://redirect-302.upstash.test',
      restToken: 'secret-token-redirect-test',
      operationTimeoutMs: 500,
      fetchImpl: redirectRejectFetch,
    });
    const limiter = new DistributedLoginRateLimiter({
      scope: 'parent_login',
      store,
      config: { windowMs: 60_000, maxIdentityAttempts: 5, maxIpAttempts: 20, operationTimeoutMs: 500 },
      hmacSecret: TEST_HMAC_SECRET_A,
    });

    const r1 = await limiter.checkAndConsume({
      sourceIp: '203.0.113.55',
      phone: '081277776666',
      studentId: 'BFA-420',
    });
    assert.equal(r1.allowed, false);
    assert.equal(r1.reason, 'STORE_UNAVAILABLE');
    assert.ok(r1.retryAfterSeconds >= 1);
    assert.equal(fetchCalls, 1, 'Tidak boleh ada retry saat redirect:error melempar TypeError');

    const r2 = await limiter.checkAndConsumeIpOnly({ sourceIp: '203.0.113.55' });
    assert.equal(r2.allowed, false);
    assert.equal(r2.reason, 'STORE_UNAVAILABLE');
    assert.equal(fetchCalls, 2, 'checkAndConsumeIpOnly juga 0 retry');

    const r3 = await limiter.checkOnly({
      sourceIp: '203.0.113.55',
      phone: '081277776666',
      studentId: 'BFA-420',
    });
    assert.equal(r3.allowed, false);
    assert.equal(r3.reason, 'STORE_UNAVAILABLE');
    assert.equal(fetchCalls, 3, 'checkOnly juga 0 retry');

    const r4 = await limiter.confirmFailure({
      phone: '081277776666',
      studentId: 'BFA-420',
      attemptId: generateAttemptId(),
    });
    assert.equal(r4, false);
    assert.equal(fetchCalls, 4);

    const r5 = await limiter.recordSuccess({
      phone: '081277776666',
      studentId: 'BFA-420',
      attemptId: generateAttemptId(),
    });
    assert.equal(r5, false);
    assert.equal(fetchCalls, 5);
    assert.ok(seenRedirectModes.every((m) => m === 'error'));
  });

  await test('E2.2-EC3: Deadline habis sebelum fallback EVAL (EVALSHA mengembalikan NOSCRIPT saat remainingForFallback <= 0) -> 0 panggilan EVAL & fail-closed STORE_UNAVAILABLE', async () => {
    const origDateNow = Date.now;
    let fakeNow = 1_700_010_000_000;
    const seenCmds: string[] = [];

    const exhaustedDeadlineFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body || '[]')) as string[];
      seenCmds.push(payload[0]);
      // Simulasikan EVALSHA menghabiskan seluruh budget deadlineMs (400ms) lalu mengembalikan NOSCRIPT
      fakeNow += 450;
      return makeMockJsonResponse(400, { error: 'NOSCRIPT No matching script. Please use EVAL.' });
    };

    Date.now = () => fakeNow;
    try {
      const store = new UpstashRedisRateLimitStore({
        restUrl: 'https://deadline-exhausted.upstash.test',
        restToken: 'secret-token-deadline-test',
        operationTimeoutMs: 400,
        fetchImpl: exhaustedDeadlineFetch,
      });
      const limiter = new DistributedLoginRateLimiter({
        scope: 'parent_login',
        store,
        config: { windowMs: 60_000, maxIdentityAttempts: 5, maxIpAttempts: 20, operationTimeoutMs: 400 },
        hmacSecret: TEST_HMAC_SECRET_A,
      });

      const res = await limiter.checkAndConsume({
        sourceIp: '203.0.113.88',
        phone: '081255554444',
        studentId: 'BFA-430',
      });
      assert.equal(res.allowed, false);
      assert.equal(res.reason, 'STORE_UNAVAILABLE');
      assert.ok(res.retryAfterSeconds >= 1);
      assert.deepEqual(
        seenCmds,
        ['EVALSHA'],
        'Saat remainingForFallback <= 0 setelah EVALSHA NOSCRIPT, wajib 0 panggilan EVAL (tidak boleh melampaui deadline)'
      );
    } finally {
      Date.now = origDateNow;
    }
  });

  console.log(`\n🎉 STAGE E2.1-R2 + E2.2 DISTRIBUTED RATE LIMIT STORE SUITE SELESAI: ${passed}/${passed} LULUS.`);
}

runDistributedRateLimiterTests().catch((err) => {
  console.error('❌ STAGE E2.1-R2 + E2.2 SUITE GAGAL:', err);
  process.exit(1);
});
