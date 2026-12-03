/**
 * BFA HUB — FIREBASE ADMIN INITIALIZATION & SIGNER RESOLUTION
 * Mode: KEYLESS-FIRST · VERCEL READY · FAIL-CLOSED · ZERO STATIC KEYS
 *
 * Mengakomodasi mekanisme autentikasi Firebase Admin secara keyless:
 * 1. Workload Identity Federation (WIF) via Vercel OIDC → Google STS → IAM Service Account Impersonation.
 * 2. Local Firebase Emulator (demo-bfa-hub) khusus development & unit test lokal.
 * 3. Google Cloud IAM Credentials API signBlob / generateAccessToken (tanpa private key lokal).
 *
 * PERLINDUNGAN KEAMANAN MUTLAK:
 * - Tidak menyimpan atau menerima private key statis (FIREBASE_PRIVATE_KEY / private_key JSON ditolak keras).
 * - Tidak melakukan silent fallback ke ADC sandbox AI Studio (ais-sandbox).
 * - Tidak mencetak token, kata sandi, atau kredensial ke sistem log.
 * - Urutan inisialisasi ketat: Target Guard -> Keyless/No-Sandbox Guard -> WIF/OIDC Validation -> Admin App Init.
 */

import admin from 'firebase-admin';
import { applicationDefault } from 'firebase-admin/app';
import type { GoogleAuth } from 'google-auth-library';
import {
  VercelWifTokenService,
  vercelWifService,
  assertNoSandboxAdcOrStaticPrivateKey,
  assertValidDestinationWifTarget,
  LEGACY_PROJECT_ID,
  LEGACY_SERVICE_ACCOUNT_EMAIL,
  LOCKED_PRODUCTION_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  PRODUCTION_SERVICE_ACCOUNT_EMAIL,
  PRODUCTION_WIF_PROVIDER_RESOURCE_NAME,
  PRODUCTION_OIDC_ISSUER,
  PRODUCTION_OIDC_AUDIENCE,
  PRODUCTION_OIDC_EXPECTED_SUBJECT,
} from './vercelWifService.js';
import {
  isValidWifProviderResourceName,
  resolveEffectiveOidcValidationPolicy,
  redactWifSecrets,
  VercelOidcValidationPolicy,
} from './keylessWifSigner.js';

const KEYLESS_WIF_PROVENANCE_TOKEN = Symbol('BFA_KEYLESS_WIF_PROVENANCE');

interface InitializedAdminAppMeta {
  provenanceToken: typeof KEYLESS_WIF_PROVENANCE_TOKEN | null;
  projectId: string;
  serviceAccountId?: string;
  wifProviderResourceName?: string;
  expectedSubject?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  isKeylessWif: boolean;
  allowProductionWifTarget: boolean;
}

const initializedAppMetadata = new WeakMap<admin.app.App, InitializedAdminAppMeta>();

/**
 * Memverifikasi apakah instance Firebase Admin App yang diberikan benar-benar diinisialisasi
 * melalui jalur resmi Keyless WIF Production pada modul ini (bukan singleton eksternal / ADC).
 */
export function hasVerifiedProductionWifAdminApp(app?: admin.app.App | null): boolean {
  if (!app) return false;
  const meta = initializedAppMetadata.get(app);
  return Boolean(
    meta &&
    meta.provenanceToken === KEYLESS_WIF_PROVENANCE_TOKEN &&
    meta.isKeylessWif === true &&
    meta.allowProductionWifTarget === true &&
    meta.projectId === PRODUCTION_PROJECT_ID &&
    app.options?.projectId === PRODUCTION_PROJECT_ID
  );
}

export interface FirebaseAdminInitConfig {
  projectId?: string;
  serviceAccountId?: string;
  credential?: any;
  requireKeylessWif?: boolean;
  allowProductionWifTarget?: boolean;
  wifProviderResourceName?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  expectedSubject?: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
}

export const EMULATOR_PROJECT_ID = 'demo-bfa-hub';

/**
 * Validasi ketat sebelum inisialisasi Firebase Admin:
 * Memastikan tidak ada private key statis maupun kredensial sandbox AI Studio (`ais-sandbox`).
 */
export function assertKeylessNoStaticPrivateKeyOrSandboxAdc(requireKeylessWif = false): void {
  if (process.env.FIREBASE_PRIVATE_KEY) {
    throw new Error('[Firebase Admin Init] FATAL: FIREBASE_PRIVATE_KEY dilarang keras. Wajib menggunakan WIF keyless / ADC.');
  }
  const rawCredsJson = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  if (rawCredsJson && (rawCredsJson.includes('"private_key"') || rawCredsJson.includes('BEGIN PRIVATE KEY') || rawCredsJson.includes('BEGIN RSA PRIVATE KEY'))) {
    throw new Error('[Firebase Admin Init] FATAL: Private key JSON dilarang keras. Wajib menggunakan WIF keyless / ADC.');
  }

  assertNoSandboxAdcOrStaticPrivateKey();

  if (requireKeylessWif && process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error(
      '[Firebase Admin Init] FATAL: Fallback GOOGLE_APPLICATION_CREDENTIALS file ditolak pada mode strict keyless WIF.'
    );
  }
}

/**
 * Mengembalikan GoogleAuth berbasis ExternalAccountClient (WIF + Vercel OIDC) bila berjalan di runtime Vercel
 * atau saat `requireKeylessWif` diaktifkan.
 * Mengembalikan null pada runtime non-Vercel yang memang mengizinkan ADC lokal.
 * Fail-closed bila di Vercel runtime namun GCP_WORKLOAD_IDENTITY_PROVIDER / SA / OIDC policy tidak valid.
 */
export function getWifGoogleAuthForProject(
  targetProjectId: string,
  customServiceAccountId?: string,
  options?: {
    requireKeylessWif?: boolean;
    allowProductionWifTarget?: boolean;
    wifProviderResourceName?: string;
    oidcIssuer?: string;
    oidcAudience?: string;
    expectedSubject?: string;
    oidcValidationPolicy?: VercelOidcValidationPolicy;
  }
): GoogleAuth | null {
  const allowProd = Boolean(options?.allowProductionWifTarget);
  if (targetProjectId === LOCKED_PRODUCTION_PROJECT_ID && !allowProd) {
    throw new Error(
      `[Firebase Admin Init] FATAL: Proyek Produksi "${LOCKED_PRODUCTION_PROJECT_ID}" dikunci (PRODUCTION LOCK) dan dilarang diakses.`
    );
  }

  if (allowProd) {
    const hasEmulatorEnv = Boolean(
      process.env.FIRESTORE_EMULATOR_HOST ||
      process.env.FIREBASE_AUTH_EMULATOR_HOST ||
      process.env.VITE_USE_EMULATOR === 'true' ||
      process.env.VITE_DEV_TARGET === 'emulator' ||
      process.env.VITE_FIREBASE_ENV === 'emulator'
    );
    if (hasEmulatorEnv || targetProjectId === EMULATOR_PROJECT_ID) {
      throw new Error(
        '[Firebase Admin Init] FATAL: Konfigurasi emulator (VITE_USE_EMULATOR / VITE_DEV_TARGET / VITE_FIREBASE_ENV / FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST) ditolak keras pada target Production.'
      );
    }

    if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
      const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
      if (vercelEnv !== 'production') {
        throw new Error(
          `[Firebase Admin Init] FATAL: Production opt-in pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
        );
      }
    }
  }

  const effectiveRequireKeyless = Boolean(options?.requireKeylessWif || allowProd);
  assertKeylessNoStaticPrivateKeyOrSandboxAdc(effectiveRequireKeyless);

  const isVercelOrWifRequired =
    effectiveRequireKeyless ||
    vercelWifService.isVercelOidcEnvironmentAvailable();

  if (!isVercelOrWifRequired) {
    return null;
  }

  if (targetProjectId === PRODUCTION_PROJECT_ID && allowProd) {
    const wifProvider = (
      options?.wifProviderResourceName ??
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ??
      ''
    ).trim();
    const saEmail = (
      customServiceAccountId ??
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ??
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ??
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ??
      ''
    ).trim();

    const rawExpectedSub =
      options?.expectedSubject !== undefined
        ? options.expectedSubject
        : process.env.VERCEL_OIDC_EXPECTED_SUB;
    const effectiveExpectedSub = (rawExpectedSub ?? '').trim();

    const rawOidcIssuer =
      options?.oidcIssuer !== undefined
        ? options.oidcIssuer
        : process.env.VERCEL_OIDC_ISSUER;
    const effectiveOidcIssuer = (rawOidcIssuer ?? '').trim();

    const rawOidcAudience =
      options?.oidcAudience !== undefined
        ? options.oidcAudience
        : process.env.VERCEL_OIDC_AUDIENCE;
    const effectiveOidcAudience = (rawOidcAudience ?? '').trim();

    assertValidDestinationWifTarget({
      projectId: targetProjectId,
      serviceAccountEmail: saEmail,
      wifProviderResourceName: wifProvider,
      expectedSubject: effectiveExpectedSub,
    });

    const effectivePolicy: VercelOidcValidationPolicy = resolveEffectiveOidcValidationPolicy({
      policy: options?.oidcValidationPolicy,
      oidcIssuer: effectiveOidcIssuer,
      oidcAudience: effectiveOidcAudience,
      expectedSubject: effectiveExpectedSub,
      projectId: PRODUCTION_PROJECT_ID,
      serviceAccountEmail: saEmail,
      wifProviderResourceName: wifProvider,
      allowProductionTarget: true,
    })!;

    const prodWifService = new VercelWifTokenService({
      wifProviderResourceName: wifProvider,
      oidcAudience: effectivePolicy.expectedAudience,
      oidcIssuer: effectivePolicy.expectedIssuer,
      expectedSubject: effectivePolicy.expectedSubject,
      oidcValidationPolicy: effectivePolicy,
      serviceAccountEmail: saEmail,
      projectId: PRODUCTION_PROJECT_ID,
      allowProductionTarget: true,
    });

    return prodWifService.createWifGoogleAuth({
      wifProviderResourceName: wifProvider,
      oidcAudience: effectivePolicy.expectedAudience,
      oidcValidationPolicy: effectivePolicy,
      serviceAccountEmail: saEmail,
      projectId: PRODUCTION_PROJECT_ID,
      allowProductionTarget: true,
    });
  }

  if (targetProjectId === LEGACY_PROJECT_ID) {
    const wifProvider = options?.wifProviderResourceName || process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;
    const saEmail =
      customServiceAccountId ||
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
      LEGACY_SERVICE_ACCOUNT_EMAIL;

    if (!wifProvider || !isValidWifProviderResourceName(wifProvider)) {
      throw new Error(
        `[Firebase Admin Init] FATAL: GCP_WORKLOAD_IDENTITY_PROVIDER untuk ${LEGACY_PROJECT_ID} belum dikonfigurasi dengan format //iam.googleapis.com/... (BELUM TERVERIFIKASI). Pool/provider tidak boleh dikarang.`
      );
    }

    if (!saEmail || !saEmail.includes('@') || saEmail.includes(LOCKED_PRODUCTION_PROJECT_ID)) {
      throw new Error(
        `[Firebase Admin Init] FATAL: Service Account Email tidak valid atau mengarah ke proyek produksi terkunci ("${saEmail}").`
      );
    }

    const legacyPolicy = resolveEffectiveOidcValidationPolicy({
      policy: options?.oidcValidationPolicy,
      oidcIssuer: options?.oidcIssuer ?? process.env.VERCEL_OIDC_ISSUER,
      oidcAudience: options?.oidcAudience ?? process.env.VERCEL_OIDC_AUDIENCE,
      expectedSubject: options?.expectedSubject ?? process.env.VERCEL_OIDC_EXPECTED_SUB,
      projectId: LEGACY_PROJECT_ID,
      serviceAccountEmail: saEmail,
      wifProviderResourceName: wifProvider,
      allowProductionTarget: false,
    });
    return vercelWifService.createWifGoogleAuth({
      wifProviderResourceName: wifProvider,
      oidcAudience: legacyPolicy?.expectedAudience ?? options?.oidcAudience ?? process.env.VERCEL_OIDC_AUDIENCE,
      oidcValidationPolicy: legacyPolicy,
      serviceAccountEmail: saEmail,
      projectId: LEGACY_PROJECT_ID,
    });
  }

  return null;
}

/**
 * Membangun ApplicationDefaultCredential resmi yang diterima oleh Firebase Admin SDK 13+ & Firestore 7+.
 * Ketika berjalan di runtime Vercel / keyless WIF, adapter internal ADC diarahkan
 * ke ExternalAccountClient WIF resmi dan menolak silent fallback ke sandbox ADC.
 */
function buildCompatibleAdcCredential(
  projectId: string,
  serviceAccountId?: string,
  config?: FirebaseAdminInitConfig
): { credential: admin.credential.Credential; isKeylessWif: boolean } {
  const requireKeylessWif = Boolean(
    config?.requireKeylessWif ||
    config?.allowProductionWifTarget ||
    process.env.VERCEL === '1' ||
    (process.env.VERCEL_OIDC_TOKEN && process.env.VERCEL_OIDC_TOKEN.trim().length > 0)
  );

  assertKeylessNoStaticPrivateKeyOrSandboxAdc(requireKeylessWif);

  const wifAuth = getWifGoogleAuthForProject(projectId, serviceAccountId, {
    requireKeylessWif,
    allowProductionWifTarget: config?.allowProductionWifTarget,
    wifProviderResourceName: config?.wifProviderResourceName,
    oidcIssuer: config?.oidcIssuer,
    oidcAudience: config?.oidcAudience,
    expectedSubject: config?.expectedSubject,
    oidcValidationPolicy: config?.oidcValidationPolicy,
  });

  if (requireKeylessWif && !wifAuth) {
    throw new Error(
      `[Firebase Admin Init] FATAL: Mode keyless WIF aktif tetapi GoogleAuth WIF gagal dibangun untuk "${projectId}". Fallback ke applicationDefault() ditolak.`
    );
  }

  const adcCredential = applicationDefault();
  if (wifAuth) {
    (adcCredential as any).googleAuth = wifAuth;
    (adcCredential as any).authClient = undefined;
  }
  return {
    credential: adcCredential,
    isKeylessWif: Boolean(wifAuth),
  };
}

/**
 * Menginisialisasi Firebase Admin SDK secara idempoten dan aman.
 * Target Utama: future-wonder-jwh4c (Legacy Recovery) atau demo-bfa-hub (Emulator).
 * Production Lock: bfa-hub-production-2026 DITOLAK KERAS secara default (kecuali allowProductionWifTarget tervalidasi).
 */
export function initFirebaseAdmin(customConfig?: FirebaseAdminInitConfig): admin.app.App {
  const allowProductionWifTarget = Boolean(customConfig?.allowProductionWifTarget);
  const hasEmulatorEnv = Boolean(
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.VITE_USE_EMULATOR === 'true' ||
    process.env.VITE_DEV_TARGET === 'emulator' ||
    process.env.VITE_FIREBASE_ENV === 'emulator'
  );

  // 0. PRODUCTION ANTI-EMULATOR, VERCEL_ENV & ANTI-CUSTOM-CREDENTIAL GUARD (SEBELUM cabang emulator & initializeApp)
  if (allowProductionWifTarget) {
    if (customConfig?.credential) {
      throw new Error(
        '[Firebase Admin Init] FATAL: customConfig.credential non-WIF ditolak keras pada mode Production opt-in. Production wajib menggunakan Keyless WIF.'
      );
    }

    if (hasEmulatorEnv || customConfig?.projectId === EMULATOR_PROJECT_ID) {
      throw new Error(
        '[Firebase Admin Init] FATAL: Environment emulator (VITE_USE_EMULATOR / VITE_DEV_TARGET / VITE_FIREBASE_ENV / FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST) DILARANG keras pada mode Production opt-in.'
      );
    }

    if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
      const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
      if (vercelEnv !== 'production') {
        throw new Error(
          `[Firebase Admin Init] FATAL: Production opt-in pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
        );
      }
    }
  }

  const isEmulator =
    !allowProductionWifTarget &&
    (hasEmulatorEnv || customConfig?.projectId === EMULATOR_PROJECT_ID);

  const projectId =
    customConfig?.projectId ||
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GCLOUD_PROJECT ||
    (isEmulator ? EMULATOR_PROJECT_ID : allowProductionWifTarget ? '' : LEGACY_PROJECT_ID);

  // 1. PRODUCTION LOCK GUARD: Melarang keras akses ke bfa-hub-production-2026 secara default
  if (
    !allowProductionWifTarget &&
    (
      projectId === LOCKED_PRODUCTION_PROJECT_ID ||
      process.env.FIREBASE_PROJECT_ID === LOCKED_PRODUCTION_PROJECT_ID ||
      process.env.GCLOUD_PROJECT === LOCKED_PRODUCTION_PROJECT_ID
    )
  ) {
    throw new Error(
      `[Firebase Admin Init] FATAL: Proyek Produksi ("${LOCKED_PRODUCTION_PROJECT_ID}") dikunci oleh PRODUCTION LOCK dan dilarang keras disentuh.`
    );
  }

  // 2. KEYLESS / ANTI-STATIC-KEY / ANTI-SANDBOX-ADC GUARD (Wajib jalan SEBELUM existingApp early-return)
  const effectiveRequireKeylessWif = Boolean(
    allowProductionWifTarget ||
    customConfig?.requireKeylessWif ||
    (!isEmulator &&
      projectId !== EMULATOR_PROJECT_ID &&
      (process.env.VERCEL === '1' ||
        (process.env.VERCEL_OIDC_TOKEN && process.env.VERCEL_OIDC_TOKEN.trim().length > 0)))
  );
  assertKeylessNoStaticPrivateKeyOrSandboxAdc(effectiveRequireKeylessWif);

  let resolvedProdProvenance:
    | {
        wifProviderResourceName: string;
        expectedSubject: string;
        oidcIssuer: string;
        oidcAudience: string;
      }
    | undefined;

  if (allowProductionWifTarget) {
    const rawExpectedSub =
      customConfig?.expectedSubject !== undefined
        ? customConfig.expectedSubject
        : process.env.VERCEL_OIDC_EXPECTED_SUB;
    const effectiveExpectedSub = (rawExpectedSub ?? '').trim();
    const rawOidcIssuer =
      customConfig?.oidcIssuer !== undefined
        ? customConfig.oidcIssuer
        : process.env.VERCEL_OIDC_ISSUER;
    const effectiveOidcIssuer = (rawOidcIssuer ?? '').trim();
    const rawOidcAudience =
      customConfig?.oidcAudience !== undefined
        ? customConfig.oidcAudience
        : process.env.VERCEL_OIDC_AUDIENCE;
    const effectiveOidcAudience = (rawOidcAudience ?? '').trim();
    const effectiveWifProvider = (
      customConfig?.wifProviderResourceName ??
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ??
      ''
    ).trim();
    const effectiveSaEmail = (
      customConfig?.serviceAccountId ??
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ??
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ??
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ??
      ''
    ).trim();

    assertValidDestinationWifTarget({
      projectId,
      serviceAccountEmail: effectiveSaEmail,
      wifProviderResourceName: effectiveWifProvider,
      expectedSubject: effectiveExpectedSub,
    });

    const verifiedProdPolicy = resolveEffectiveOidcValidationPolicy({
      policy: customConfig?.oidcValidationPolicy,
      oidcIssuer: effectiveOidcIssuer,
      oidcAudience: effectiveOidcAudience,
      expectedSubject: effectiveExpectedSub,
      projectId,
      serviceAccountEmail: effectiveSaEmail,
      wifProviderResourceName: effectiveWifProvider,
      allowProductionTarget: true,
    })!;

    resolvedProdProvenance = {
      wifProviderResourceName: effectiveWifProvider,
      expectedSubject: verifiedProdPolicy.expectedSubject || effectiveExpectedSub,
      oidcIssuer: verifiedProdPolicy.expectedIssuer || effectiveOidcIssuer,
      oidcAudience: verifiedProdPolicy.expectedAudience || effectiveOidcAudience,
    };
  } else if (projectId !== LEGACY_PROJECT_ID && projectId !== EMULATOR_PROJECT_ID) {
    // Tolak target project asing yang tidak diizinkan (termasuk bfa-hub-staging)
    throw new Error(
      `[Firebase Admin Init] FATAL: Target Project ID "${projectId}" ditolak. Hanya "${LEGACY_PROJECT_ID}" atau "${EMULATOR_PROJECT_ID}" yang diizinkan.`
    );
  }

  // 3. Resolusi Service Account Email sebelum inisialisasi
  let serviceAccountId: string | undefined;
  if (projectId === PRODUCTION_PROJECT_ID && allowProductionWifTarget) {
    serviceAccountId = (
      customConfig?.serviceAccountId ??
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ??
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ??
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ??
      ''
    ).trim();
    assertValidDestinationWifTarget({
      projectId,
      serviceAccountEmail: serviceAccountId,
      wifProviderResourceName: (
        customConfig?.wifProviderResourceName ??
        process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ??
        ''
      ).trim(),
      expectedSubject: (
        customConfig?.expectedSubject !== undefined
          ? customConfig.expectedSubject
          : (process.env.VERCEL_OIDC_EXPECTED_SUB ?? '')
      ).trim(),
    });
  } else if (projectId === LEGACY_PROJECT_ID) {
    serviceAccountId =
      customConfig?.serviceAccountId ||
      process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
      process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
      LEGACY_SERVICE_ACCOUNT_EMAIL;

    if (!serviceAccountId || !serviceAccountId.trim() || !serviceAccountId.includes('@')) {
      throw new Error(
        '[Firebase Admin Init] FATAL: Service Account Email untuk future-wonder-jwh4c wajib valid.'
      );
    }

    if (serviceAccountId.includes(LOCKED_PRODUCTION_PROJECT_ID)) {
      throw new Error(
        `[Firebase Admin Init] FATAL: Service Account Produksi ("${serviceAccountId}") diblokir oleh PRODUCTION LOCK!`
      );
    }
    if (serviceAccountId.includes('ais-sandbox') || serviceAccountId.includes('@ais-')) {
      throw new Error(
        `[Firebase Admin Init] FATAL: Service Account sandbox AI Studio ("${serviceAccountId}") ditolak!`
      );
    }
  } else {
    serviceAccountId = customConfig?.serviceAccountId || 'demo-emulator@demo-bfa-hub.iam.gserviceaccount.com';
  }

  // 4. Validasi ulang provenance & konsistensi penuh jika instance Admin App sudah ada (F1-R2)
  // Jangan pernah memakai keberadaan properti `.googleAuth` sebagai bukti Keyless WIF
  // dan jangan pernah menghapus/mengganti singleton eksternal secara otomatis.
  if (admin.apps.length > 0) {
    const existingApp = admin.apps[0]!;
    const existingMeta = initializedAppMetadata.get(existingApp);

    if (
      existingApp.options.projectId &&
      existingApp.options.projectId !== projectId
    ) {
      throw new Error(
        `[Firebase Admin Init] FATAL: Konflik isolasi project! Admin App aktif terikat ke "${existingApp.options.projectId}", namun "${projectId}" diminta.`
      );
    }

    const existingSa = existingApp.options.serviceAccountId || existingMeta?.serviceAccountId;
    if (existingSa && serviceAccountId && existingSa !== serviceAccountId) {
      throw new Error(
        `[Firebase Admin Init] FATAL: Konflik isolasi Service Account! Admin App aktif terikat ke "${existingSa}", namun "${serviceAccountId}" diminta.`
      );
    }

    if (!allowProductionWifTarget && existingMeta?.allowProductionWifTarget) {
      throw new Error(
        '[Firebase Admin Init] FATAL: Admin App aktif milik target Production WIF tidak boleh digunakan ulang oleh target non-Production.'
      );
    }

    if (allowProductionWifTarget) {
      if (
        !existingMeta ||
        existingMeta.provenanceToken !== KEYLESS_WIF_PROVENANCE_TOKEN ||
        !existingMeta.isKeylessWif ||
        !existingMeta.allowProductionWifTarget
      ) {
        throw new Error(
          '[Firebase Admin Init] FATAL: Admin App aktif tidak memiliki provenance Keyless WIF Production yang terverifikasi (singleton eksternal atau non-WIF ADC ditolak fail-closed).'
        );
      }

      if (
        existingApp.options.projectId !== PRODUCTION_PROJECT_ID ||
        existingMeta.projectId !== PRODUCTION_PROJECT_ID
      ) {
        throw new Error(
          `[Firebase Admin Init] FATAL: Provenance projectId Admin App aktif ("${existingApp.options.projectId || '<kosong>'}") tidak cocok dengan "${PRODUCTION_PROJECT_ID}".`
        );
      }

      if (!existingMeta.serviceAccountId || existingMeta.serviceAccountId !== serviceAccountId) {
        throw new Error(
          `[Firebase Admin Init] FATAL: Provenance Service Account Admin App aktif ("${existingMeta.serviceAccountId || '<kosong>'}") tidak cocok dengan "${serviceAccountId}".`
        );
      }

      if (
        !resolvedProdProvenance ||
        existingMeta.wifProviderResourceName !== resolvedProdProvenance.wifProviderResourceName ||
        existingMeta.expectedSubject !== resolvedProdProvenance.expectedSubject ||
        existingMeta.oidcIssuer !== resolvedProdProvenance.oidcIssuer ||
        existingMeta.oidcAudience !== resolvedProdProvenance.oidcAudience
      ) {
        throw new Error(
          '[Firebase Admin Init] FATAL: Provenance konfigurasi WIF/OIDC pada Admin App aktif tidak cocok dengan konfigurasi Production yang diminta.'
        );
      }
    } else if (effectiveRequireKeylessWif && !customConfig?.credential) {
      if (
        !existingMeta ||
        existingMeta.provenanceToken !== KEYLESS_WIF_PROVENANCE_TOKEN ||
        !existingMeta.isKeylessWif
      ) {
        throw new Error(
          '[Firebase Admin Init] FATAL: Admin App aktif tidak memiliki provenance Keyless WIF terverifikasi sementara mode strict requireKeylessWif aktif.'
        );
      }
    }

    return existingApp;
  }

  // 5. Custom Credential Injection (khusus unit/mock testing terisolasi — dilarang keras pada Production opt-in)
  if (!allowProductionWifTarget && customConfig?.credential) {
    const app = admin.initializeApp({
      credential: customConfig.credential,
      projectId,
      serviceAccountId,
    });
    initializedAppMetadata.set(app, {
      provenanceToken: null,
      projectId,
      serviceAccountId,
      isKeylessWif: false,
      allowProductionWifTarget: false,
    });
    return app;
  }

  // 6. Jalur Local Firebase Emulator (demo-bfa-hub) — tidak pernah dapat dicapai pada mode Production
  if (!allowProductionWifTarget && (isEmulator || projectId === EMULATOR_PROJECT_ID)) {
    const app = admin.initializeApp({
      credential: applicationDefault(),
      projectId: EMULATOR_PROJECT_ID,
      serviceAccountId,
    });
    initializedAppMetadata.set(app, {
      provenanceToken: null,
      projectId: EMULATOR_PROJECT_ID,
      serviceAccountId,
      isKeylessWif: false,
      allowProductionWifTarget: false,
    });
    return app;
  }

  // 7. Jalur Keyless WIF
  try {
    const built = buildCompatibleAdcCredential(projectId, serviceAccountId, customConfig);
    const app = admin.initializeApp({
      credential: built.credential,
      projectId,
      serviceAccountId,
    });
    initializedAppMetadata.set(app, {
      provenanceToken: built.isKeylessWif ? KEYLESS_WIF_PROVENANCE_TOKEN : null,
      projectId,
      serviceAccountId,
      wifProviderResourceName: resolvedProdProvenance?.wifProviderResourceName,
      expectedSubject: resolvedProdProvenance?.expectedSubject,
      oidcIssuer: resolvedProdProvenance?.oidcIssuer,
      oidcAudience: resolvedProdProvenance?.oidcAudience,
      isKeylessWif: built.isKeylessWif,
      allowProductionWifTarget,
    });
    return app;
  } catch (initErr: any) {
    const safeMsg = redactWifSecrets(initErr?.message || initErr);
    console.error(`[Firebase Admin Init] FATAL: Inisialisasi Firebase Admin (${projectId}) gagal:`, safeMsg);
    throw new Error(safeMsg);
  }
}

