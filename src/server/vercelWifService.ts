/**
 * BFA HUB — VERCEL OIDC & GOOGLE CLOUD WORKLOAD IDENTITY FEDERATION (WIF) SERVICE
 * Mode: KEYLESS-FIRST · ZERO-TRUST · IN-MEMORY TOKEN CACHING · FAIL-CLOSED
 *
 * Service ini mengelola lifecycle Vercel OIDC token, pertukaran token Google STS,
 * impersonasi Service Account, dan penerbitan Firebase Custom Token tanpa kunci privat lokal.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { GoogleAuth, ExternalAccountClient } from 'google-auth-library';
import {
  getRuntimeVercelOidcToken,
  exchangeOidcForGoogleStsTokenDetailed,
  impersonateServiceAccountDetailed,
  generateFirebaseCustomTokenKeyless,
  validateVercelOidcToken,
  isValidWifProviderResourceName,
  isProductionWifProviderResourceName,
  isProductionServiceAccountEmail,
  isProductionWifContext,
  resolveEffectiveOidcValidationPolicy,
  redactWifSecrets,
  PRODUCTION_WIF_CONSTANTS,
  WifSignerConfig,
  OidcRequestHeaders,
  VercelOidcValidationPolicy,
  VercelOidcJwtPayload,
} from './keylessWifSigner.js';

export const LEGACY_PROJECT_ID = 'future-wonder-jwh4c';
export const LEGACY_DATABASE_ID = 'ai-studio-bfahubbintangfut-e02f4d35-ecd3-486e-9ee5-9fa8b9a78283';
export const LEGACY_SERVICE_ACCOUNT_EMAIL =
  'bfa-backend@future-wonder-jwh4c.iam.gserviceaccount.com';

export const LOCKED_PRODUCTION_PROJECT_ID = 'bfa-hub-production-2026';
export const PRODUCTION_PROJECT_ID = PRODUCTION_WIF_CONSTANTS.projectId;
export const PRODUCTION_PROJECT_NUMBER = PRODUCTION_WIF_CONSTANTS.projectNumber;
export const PRODUCTION_DATABASE_ID = PRODUCTION_WIF_CONSTANTS.databaseId;
export const PRODUCTION_SERVICE_ACCOUNT_EMAIL = PRODUCTION_WIF_CONSTANTS.serviceAccountEmail;
export const PRODUCTION_WIF_POOL_ID = PRODUCTION_WIF_CONSTANTS.workloadIdentityPoolId;
export const PRODUCTION_WIF_PROVIDER_ID = PRODUCTION_WIF_CONSTANTS.workloadIdentityProviderId;
export const PRODUCTION_WIF_PROVIDER_RESOURCE_NAME = PRODUCTION_WIF_CONSTANTS.wifProviderResourceName;
export const PRODUCTION_OIDC_ISSUER = PRODUCTION_WIF_CONSTANTS.oidcIssuer;
export const PRODUCTION_OIDC_AUDIENCE = PRODUCTION_WIF_CONSTANTS.oidcAudience;
export const PRODUCTION_OIDC_EXPECTED_SUBJECT = PRODUCTION_WIF_CONSTANTS.expectedSubject;

export interface VercelWifServiceOptions {
  wifProviderResourceName?: string;
  wifAudience?: string; // Alias kompatibilitas untuk wifProviderResourceName (//iam.googleapis.com/...)
  oidcAudience?: string; // Audien klaim OIDC Vercel (https://vercel.com/bfa6), terpisah dari WIF Provider Resource Name
  oidcIssuer?: string; // Issuer klaim OIDC Vercel (https://oidc.vercel.com/bfa6)
  expectedSubject?: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
  serviceAccountEmail?: string;
  projectId?: string;
  allowProductionTarget?: boolean;
  fetchFn?: typeof fetch;
  sdkGetVercelOidcToken?: (options?: { audience?: string }) => Promise<string>;
  sdkExchangeVercelOidcToken?: (options: { token: string; audience?: string; skipCache?: boolean }) => Promise<string>;
}

export interface CachedTokenEntry {
  accessToken: string;
  expiresAt: number; // Unix timestamp dalam ms
}

/**
 * Memastikan tidak ada private key statis maupun kredensial sandbox AI Studio (`ais-sandbox`)
 * yang disisipkan atau digunakan sebagai fallback WIF.
 */
export function assertNoSandboxAdcOrStaticPrivateKey(env: NodeJS.ProcessEnv = process.env): void {
  if (env.FIREBASE_PRIVATE_KEY && env.FIREBASE_PRIVATE_KEY.trim().length > 0) {
    throw new Error('[Keyless WIF Guard] FATAL: FIREBASE_PRIVATE_KEY dilarang keras. Wajib menggunakan WIF keyless.');
  }

  const rawCredsJson = env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  if (rawCredsJson && rawCredsJson.trim().length > 0) {
    if (rawCredsJson.includes('"private_key"') || rawCredsJson.includes('BEGIN PRIVATE KEY') || rawCredsJson.includes('BEGIN RSA PRIVATE KEY')) {
      throw new Error('[Keyless WIF Guard] FATAL: Private key JSON pada GOOGLE_APPLICATION_CREDENTIALS_JSON dilarang keras.');
    }
    if (rawCredsJson.includes('ais-sandbox') || rawCredsJson.includes('@ais-')) {
      throw new Error('[Keyless WIF Guard] FATAL: Kredensial sandbox AI Studio (ais-sandbox) terdeteksi di GOOGLE_APPLICATION_CREDENTIALS_JSON.');
    }
  }

  const saEnvCandidates = [
    env.FIREBASE_SERVICE_ACCOUNT_EMAIL,
    env.FIREBASE_SERVICE_ACCOUNT_ID,
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    env.CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT,
  ];
  for (const sa of saEnvCandidates) {
    if (sa && (sa.includes('ais-sandbox') || sa.includes('@ais-'))) {
      throw new Error(`[Keyless WIF Guard] FATAL: Identitas sandbox AI Studio ("${sa}") ditolak keras.`);
    }
  }

  const credPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credPath) {
    if (credPath.includes('ais-sandbox')) {
      throw new Error('[Keyless WIF Guard] FATAL: Path GOOGLE_APPLICATION_CREDENTIALS mengarah ke sandbox AI Studio dan ditolak.');
    }
    if (fs.existsSync(credPath)) {
      try {
        const content = fs.readFileSync(credPath, 'utf8');
        if (content.includes('"private_key"') || content.includes('BEGIN PRIVATE KEY') || content.includes('BEGIN RSA PRIVATE KEY')) {
          throw new Error('[Keyless WIF Guard] FATAL: File GOOGLE_APPLICATION_CREDENTIALS berisi private_key statis dan ditolak di mode keyless.');
        }
        if (content.includes('ais-sandbox') || content.includes('@ais-')) {
          throw new Error('[Keyless WIF Guard] FATAL: File GOOGLE_APPLICATION_CREDENTIALS berisi identitas sandbox AI Studio (ais-sandbox) dan ditolak.');
        }
      } catch (err: any) {
        if (err?.message?.includes('[Keyless WIF Guard]')) throw err;
      }
    }
  }
}

/**
 * Validasi ketat target Destination Production (`bfa-hub-production-2026`).
 * Menolak project legacy (`future-wonder-jwh4c`), menolak tertukarnya database ID (`e02f4d35` vs `e02d4f35`),
 * menolak `(default)`, dan memvalidasi Service Account serta WIF Provider Production.
 */
export function assertValidDestinationWifTarget(params: {
  projectId?: string;
  databaseId?: string;
  serviceAccountEmail?: string;
  wifProviderResourceName?: string;
  expectedSubject?: string;
}): void {
  const projectId = (params.projectId || '').trim();
  if (projectId === LEGACY_PROJECT_ID) {
    throw new Error(
      `[Destination Target Guard] FATAL: Project ID legacy ("${LEGACY_PROJECT_ID}") DITOLAK sebagai destination Production!`
    );
  }
  if (projectId !== PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[Destination Target Guard] FATAL: Destination Project ID "${projectId}" tidak valid; wajib "${PRODUCTION_PROJECT_ID}".`
    );
  }

  if (params.databaseId !== undefined) {
    const dbId = params.databaseId.trim();
    if (dbId === LEGACY_DATABASE_ID) {
      throw new Error(
        `[Destination Target Guard] FATAL: Database ID Source legacy ("${LEGACY_DATABASE_ID}") tertukar ke Destination! Wajib "${PRODUCTION_DATABASE_ID}".`
      );
    }
    if (dbId !== PRODUCTION_DATABASE_ID) {
      throw new Error(
        `[Destination Target Guard] FATAL: Destination Database ID "${dbId}" tidak valid; wajib "${PRODUCTION_DATABASE_ID}".`
      );
    }
  }

  if (params.serviceAccountEmail !== undefined) {
    const sa = params.serviceAccountEmail.trim();
    if (sa.includes('ais-sandbox') || sa.includes('@ais-')) {
      throw new Error(`[Destination Target Guard] FATAL: Service Account sandbox AI Studio ("${sa}") ditolak.`);
    }
    if (sa !== PRODUCTION_SERVICE_ACCOUNT_EMAIL) {
      throw new Error(
        `[Destination Target Guard] FATAL: Service Account Destination "${sa}" tidak cocok; wajib "${PRODUCTION_SERVICE_ACCOUNT_EMAIL}".`
      );
    }
  }

  if (params.wifProviderResourceName !== undefined) {
    const wif = params.wifProviderResourceName.trim();
    if (wif !== PRODUCTION_WIF_PROVIDER_RESOURCE_NAME) {
      throw new Error(
        `[Destination Target Guard] FATAL: WIF Provider Resource Name "${wif}" tidak cocok dengan provider Production "${PRODUCTION_WIF_PROVIDER_RESOURCE_NAME}".`
      );
    }
  }

  if (params.expectedSubject !== undefined) {
    const sub = params.expectedSubject.trim();
    if (!sub || sub !== PRODUCTION_OIDC_EXPECTED_SUBJECT) {
      throw new Error(
        `[Destination Target Guard] FATAL: OIDC expectedSubject "${sub || '<kosong>'}" tidak valid; wajib "${PRODUCTION_OIDC_EXPECTED_SUBJECT}".`
      );
    }
  }
}

/**
 * Validasi ketat target Source Legacy (`future-wonder-jwh4c`) agar tidak pernah tertukar dengan Destination.
 */
export function assertValidSourceLegacyTarget(params: {
  projectId?: string;
  databaseId?: string;
  serviceAccountEmail?: string;
}): void {
  const projectId = (params.projectId || '').trim();
  if (projectId === PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[Source Target Guard] FATAL: Project ID Production ("${PRODUCTION_PROJECT_ID}") DITOLAK sebagai Source legacy!`
    );
  }
  if (projectId !== LEGACY_PROJECT_ID) {
    throw new Error(
      `[Source Target Guard] FATAL: Source Project ID "${projectId}" tidak valid; wajib "${LEGACY_PROJECT_ID}".`
    );
  }

  if (params.databaseId !== undefined) {
    const dbId = params.databaseId.trim();
    if (dbId === PRODUCTION_DATABASE_ID) {
      throw new Error(
        `[Source Target Guard] FATAL: Database ID Destination ("${PRODUCTION_DATABASE_ID}") tertukar ke Source! Wajib "${LEGACY_DATABASE_ID}".`
      );
    }
    if (dbId !== LEGACY_DATABASE_ID) {
      throw new Error(
        `[Source Target Guard] FATAL: Source Database ID "${dbId}" tidak valid; wajib "${LEGACY_DATABASE_ID}".`
      );
    }
  }

  if (params.serviceAccountEmail !== undefined) {
    const sa = params.serviceAccountEmail.trim();
    if (!sa.endsWith(`@${LEGACY_PROJECT_ID}.iam.gserviceaccount.com`)) {
      throw new Error(
        `[Source Target Guard] FATAL: Service Account Source "${sa}" tidak terikat pada "${LEGACY_PROJECT_ID}".`
      );
    }
  }
}

export class VercelWifTokenService {
  private wifProviderResourceName?: string;
  private oidcAudience?: string;
  private oidcIssuer?: string;
  private expectedSubject?: string;
  private oidcValidationPolicy?: VercelOidcValidationPolicy;
  private serviceAccountEmail?: string;
  private projectId?: string;
  private allowProductionTarget: boolean;
  private fetchFn: typeof fetch;
  private sdkGetVercelOidcToken?: (options?: { audience?: string }) => Promise<string>;
  private sdkExchangeVercelOidcToken?: (options: { token: string; audience?: string; skipCache?: boolean }) => Promise<string>;

  private stsTokenCache: Map<string, CachedTokenEntry> = new Map();
  private saTokenCache: Map<string, CachedTokenEntry> = new Map();

  constructor(options: VercelWifServiceOptions = {}) {
    const resolvedProvider =
      options.wifProviderResourceName !== undefined
        ? options.wifProviderResourceName
        : options.wifAudience !== undefined
          ? options.wifAudience
          : process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;

    this.wifProviderResourceName = resolvedProvider?.trim() || undefined;
    this.oidcAudience = (options.oidcAudience ?? process.env.VERCEL_OIDC_AUDIENCE)?.trim() || undefined;
    this.oidcIssuer = (options.oidcIssuer ?? process.env.VERCEL_OIDC_ISSUER)?.trim() || undefined;
    const rawExpectedSub = options.expectedSubject !== undefined
      ? options.expectedSubject
      : process.env.VERCEL_OIDC_EXPECTED_SUB;
    this.expectedSubject = rawExpectedSub !== undefined ? rawExpectedSub.trim() : undefined;
    this.allowProductionTarget = Boolean(options.allowProductionTarget);

    this.projectId =
      options.projectId !== undefined
        ? (options.projectId.trim() || undefined)
        : (
            process.env.FIREBASE_PROJECT_ID ||
            process.env.GCLOUD_PROJECT ||
            (this.allowProductionTarget ? undefined : LEGACY_PROJECT_ID)
          );
    this.serviceAccountEmail =
      options.serviceAccountEmail !== undefined
        ? (options.serviceAccountEmail.trim() || undefined)
        : (
            process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
            process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
            process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
            (this.projectId === LEGACY_PROJECT_ID && !this.allowProductionTarget ? LEGACY_SERVICE_ACCOUNT_EMAIL : undefined)
          );

    this.oidcValidationPolicy = resolveEffectiveOidcValidationPolicy({
      policy: options.oidcValidationPolicy,
      oidcIssuer: this.oidcIssuer,
      oidcAudience: this.oidcAudience,
      expectedSubject: this.expectedSubject,
      projectId: this.projectId,
      serviceAccountEmail: this.serviceAccountEmail,
      wifProviderResourceName: this.wifProviderResourceName,
      allowProductionTarget: this.allowProductionTarget,
    });

    this.fetchFn = options.fetchFn || fetch;
    this.sdkGetVercelOidcToken = options.sdkGetVercelOidcToken;
    this.sdkExchangeVercelOidcToken = options.sdkExchangeVercelOidcToken;
  }

  public getConfiguredOidcAudience(): string | undefined {
    return this.oidcAudience;
  }

  public getEffectiveOidcValidationPolicy(): VercelOidcValidationPolicy | undefined {
    return this.oidcValidationPolicy;
  }

  private assertTargetAccessAllowed(
    projectId?: string,
    serviceAccountEmail?: string,
    allowProductionOverride?: boolean,
    wifProviderResourceName?: string,
    expectedSubject?: string
  ): void {
    if (allowProductionOverride === true && !this.allowProductionTarget) {
      throw new Error(
        `[VercelWifService] FATAL: Instance non-Production tidak boleh dinaikkan ke mode Production melalui parameter override (PRODUCTION LOCK).`
      );
    }

    const canUseProd = Boolean(allowProductionOverride ?? this.allowProductionTarget);
    const isProdTarget =
      projectId === LOCKED_PRODUCTION_PROJECT_ID ||
      isProductionServiceAccountEmail(serviceAccountEmail) ||
      isProductionWifProviderResourceName(wifProviderResourceName);

    if (isProdTarget && !canUseProd) {
      throw new Error(
        `[VercelWifService] FATAL: Proyek, Service Account, atau WIF Provider Produksi ("${LOCKED_PRODUCTION_PROJECT_ID}") dikunci dan dilarang diakses (PRODUCTION LOCK).`
      );
    }

    if (canUseProd) {
      const normalizedSa = (serviceAccountEmail ?? '').trim();
      const normalizedWif = (wifProviderResourceName ?? '').trim();
      const effectiveExpectedSubject =
        expectedSubject !== undefined
          ? expectedSubject
          : this.expectedSubject !== undefined
            ? this.expectedSubject
            : (process.env.VERCEL_OIDC_EXPECTED_SUB ?? '');

      if (!normalizedWif) {
        throw new Error(
          `[VercelWifService] FATAL: WIF Provider Resource Name Production wajib disetel secara eksplisit ("${PRODUCTION_WIF_PROVIDER_RESOURCE_NAME}").`
        );
      }
      if (!normalizedSa) {
        throw new Error(
          `[VercelWifService] FATAL: Service Account Email Production wajib disetel secara eksplisit ("${PRODUCTION_SERVICE_ACCOUNT_EMAIL}").`
        );
      }

      assertValidDestinationWifTarget({
        projectId,
        serviceAccountEmail: normalizedSa,
        wifProviderResourceName: normalizedWif,
        expectedSubject: effectiveExpectedSubject,
      });
    }
  }

  private computeTokenFingerprint(oidcToken: string): string {
    if (!oidcToken || !oidcToken.trim()) {
      throw new Error('[VercelWifService] FATAL: Tidak dapat menghitung fingerprint untuk OIDC token kosong.');
    }
    return crypto.createHash('sha256').update(oidcToken.trim()).digest('hex');
  }

  private computePolicyFingerprint(params: {
    wifProvider: string;
    serviceAccountEmail?: string;
    projectId?: string;
    policy?: VercelOidcValidationPolicy;
  }): string {
    const canonical = JSON.stringify({
      projectId: params.projectId || '',
      wifProvider: params.wifProvider,
      serviceAccountEmail: params.serviceAccountEmail || '',
      allowProductionTarget: this.allowProductionTarget,
      policy: params.policy
        ? {
            expectedIssuer: params.policy.expectedIssuer ?? null,
            expectedAudience: params.policy.expectedAudience ?? null,
            expectedSubject: params.policy.expectedSubject ?? null,
            allowedSubjects: params.policy.allowedSubjects ? [...params.policy.allowedSubjects].sort() : null,
            requiredEnvironment: params.policy.requiredEnvironment ?? null,
            rejectPreviewAndDev: Boolean(params.policy.rejectPreviewAndDev),
            requireExpiration: params.policy.requireExpiration !== false,
          }
        : null,
    });
    return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  }

  private computeBoundedExpiryMs(params: {
    nowMs: number;
    oidcPayload: VercelOidcJwtPayload;
    upstreamExpireMs?: number;
  }): number {
    const maxWindowMs = params.nowMs + 55 * 60 * 1000;
    const oidcExpMs =
      typeof params.oidcPayload.exp === 'number' && Number.isFinite(params.oidcPayload.exp)
        ? params.oidcPayload.exp * 1000
        : maxWindowMs;
    const upstreamBoundedMs =
      typeof params.upstreamExpireMs === 'number' && Number.isFinite(params.upstreamExpireMs)
        ? Math.max(params.nowMs, params.upstreamExpireMs - 30_000)
        : maxWindowMs;
    return Math.min(maxWindowMs, oidcExpMs, upstreamBoundedMs);
  }

  private async resolveAndValidateOidcForRequest(params: {
    oidcToken?: string;
    reqHeaders?: OidcRequestHeaders;
    wifProvider: string;
    serviceAccountEmail?: string;
    validationPolicy?: VercelOidcValidationPolicy;
  }): Promise<{
    oidcToken: string;
    oidcPayload: VercelOidcJwtPayload;
    effectivePolicy: VercelOidcValidationPolicy | undefined;
    policyFingerprint: string;
  }> {
    const effectivePolicy = resolveEffectiveOidcValidationPolicy({
      policy: params.validationPolicy ?? this.oidcValidationPolicy,
      oidcIssuer: this.oidcIssuer,
      oidcAudience: this.oidcAudience,
      expectedSubject: this.expectedSubject,
      projectId: this.projectId,
      serviceAccountEmail: params.serviceAccountEmail ?? this.serviceAccountEmail,
      wifProviderResourceName: params.wifProvider,
      allowProductionTarget: this.allowProductionTarget,
    });

    const rawToken =
      params.oidcToken !== undefined
        ? params.oidcToken
        : await this.getVercelOidcToken({
            reqHeaders: params.reqHeaders,
            oidcAudience: effectivePolicy?.expectedAudience ?? this.oidcAudience,
            validationPolicy: effectivePolicy,
          });

    const oidcToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    const oidcPayload = validateVercelOidcToken(oidcToken, effectivePolicy ?? {});
    const policyFingerprint = this.computePolicyFingerprint({
      wifProvider: params.wifProvider,
      serviceAccountEmail: params.serviceAccountEmail ?? this.serviceAccountEmail,
      projectId: this.projectId,
      policy: effectivePolicy,
    });

    return {
      oidcToken,
      oidcPayload,
      effectivePolicy,
      policyFingerprint,
    };
  }

  /**
   * Memeriksa apakah runtime saat ini menyediakan Vercel OIDC token atau berjalan di Vercel.
   */
  public isVercelOidcEnvironmentAvailable(): boolean {
    return (
      process.env.VERCEL === '1' ||
      Boolean(process.env.VERCEL_OIDC_TOKEN && process.env.VERCEL_OIDC_TOKEN.trim().length > 0)
    );
  }

  /**
   * Membangun instance resmi GoogleAuth dengan ExternalAccountClient (IdentityPoolClient)
   * menggunakan Vercel OIDC sebagai subject_token_supplier request-scoped untuk Google STS + SA impersonation.
   */
  public createWifGoogleAuth(options: {
    wifAudience?: string;
    wifProviderResourceName?: string;
    oidcAudience?: string;
    oidcValidationPolicy?: VercelOidcValidationPolicy;
    serviceAccountEmail: string;
    projectId: string;
    allowProductionTarget?: boolean;
    scopes?: string[];
  }): GoogleAuth {
    const { serviceAccountEmail, projectId } = options;
    const wifProviderResourceName = options.wifProviderResourceName || options.wifAudience || '';

    assertNoSandboxAdcOrStaticPrivateKey();
    this.assertTargetAccessAllowed(
      projectId,
      serviceAccountEmail,
      options.allowProductionTarget,
      wifProviderResourceName,
      options.oidcValidationPolicy?.expectedSubject
    );

    if (!wifProviderResourceName || !isValidWifProviderResourceName(wifProviderResourceName)) {
      throw new Error(
        `[VercelWifService] FATAL: WIF Provider Resource Name tidak valid ("${wifProviderResourceName}"). ` +
        `Wajib menggunakan format "//iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}".`
      );
    }
    if (!serviceAccountEmail || !serviceAccountEmail.includes('@')) {
      throw new Error(`[VercelWifService] FATAL: Service Account Email tidak valid ("${serviceAccountEmail}").`);
    }

    const effectiveOidcAudience = options.oidcAudience ?? this.oidcAudience ?? this.oidcValidationPolicy?.expectedAudience;
    const effectivePolicy = resolveEffectiveOidcValidationPolicy({
      policy: options.oidcValidationPolicy ?? this.oidcValidationPolicy,
      oidcIssuer: this.oidcIssuer,
      oidcAudience: effectiveOidcAudience,
      expectedSubject: this.expectedSubject,
      projectId,
      serviceAccountEmail,
      wifProviderResourceName,
      allowProductionTarget: options.allowProductionTarget ?? this.allowProductionTarget,
    });

    const scopes = options.scopes || [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/firebase.database',
      'https://www.googleapis.com/auth/firebase.messaging',
      'https://www.googleapis.com/auth/identitytoolkit',
      'https://www.googleapis.com/auth/userinfo.email',
    ];

    const externalAccountClient = ExternalAccountClient.fromJSON({
      type: 'external_account',
      audience: wifProviderResourceName,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'https://sts.googleapis.com/v1/token',
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccountEmail)}:generateAccessToken`,
      scopes,
      subject_token_supplier: {
        getSubjectToken: async () => {
          return await this.getVercelOidcToken({
            oidcAudience: effectiveOidcAudience,
            validationPolicy: effectivePolicy,
          });
        },
      },
    });

    if (!externalAccountClient) {
      throw new Error('[VercelWifService] FATAL: Gagal membuat ExternalAccountClient untuk WIF.');
    }

    return new GoogleAuth({
      authClient: externalAccountClient,
      projectId,
      scopes,
    });
  }

  /**
   * Memeriksa apakah variabel lingkungan WIF terkonfigurasi secara valid.
   */
  public isWifConfigured(customProviderResourceName?: string, customSaEmail?: string): boolean {
    const wifProvider = customProviderResourceName !== undefined ? customProviderResourceName : this.wifProviderResourceName;
    const saEmail = customSaEmail !== undefined ? customSaEmail : this.serviceAccountEmail;
    if (!wifProvider || !isValidWifProviderResourceName(wifProvider) || !saEmail || !saEmail.includes('@')) {
      return false;
    }
    if (saEmail.includes('ais-sandbox') || saEmail.includes('@ais-')) {
      return false;
    }
    if (!this.allowProductionTarget && saEmail.includes(LOCKED_PRODUCTION_PROJECT_ID)) {
      return false;
    }
    return true;
  }

  /**
   * Mengambil Vercel OIDC Token dari konteks request-scoped (@vercel/oidc / AsyncLocalStorage / reqHeaders terpercaya)
   * serta memvalidasi klaim OIDC bila validationPolicy atau konteks Production aktif.
   */
  public async getVercelOidcToken(options?: {
    reqHeaders?: OidcRequestHeaders;
    oidcAudience?: string;
    validationPolicy?: VercelOidcValidationPolicy;
    allowHeaderOutsideVercel?: boolean;
  }): Promise<string> {
    const policy = resolveEffectiveOidcValidationPolicy({
      policy: options?.validationPolicy ?? this.oidcValidationPolicy,
      oidcIssuer: this.oidcIssuer,
      oidcAudience: options?.oidcAudience ?? this.oidcAudience,
      expectedSubject: this.expectedSubject,
      projectId: this.projectId,
      serviceAccountEmail: this.serviceAccountEmail,
      wifProviderResourceName: this.wifProviderResourceName,
      allowProductionTarget: this.allowProductionTarget,
    });
    const token = await getRuntimeVercelOidcToken({
      reqHeaders: options?.reqHeaders,
      oidcAudience: options?.oidcAudience ?? policy?.expectedAudience ?? this.oidcAudience,
      validationPolicy: policy,
      allowHeaderOutsideVercel: options?.allowHeaderOutsideVercel,
      sdkGetVercelOidcToken: this.sdkGetVercelOidcToken,
      sdkExchangeVercelOidcToken: this.sdkExchangeVercelOidcToken,
    });
    if (!token) {
      throw new Error('[VercelWifService] FATAL: Vercel OIDC Token tidak ditemukan di runtime atau konteks request ini.');
    }
    return token;
  }

  /**
   * Menukarkan Vercel OIDC Token dengan Access Token Google STS (dengan validasi OIDC sebelum membaca cache).
   */
  public async getGoogleStsAccessToken(options?: {
    oidcToken?: string;
    reqHeaders?: OidcRequestHeaders;
    wifAudience?: string;
    wifProviderResourceName?: string;
    validationPolicy?: VercelOidcValidationPolicy;
  }): Promise<string> {
    assertNoSandboxAdcOrStaticPrivateKey();

    const wifProvider = options?.wifProviderResourceName || options?.wifAudience || this.wifProviderResourceName;
    if (!wifProvider) {
      throw new Error(
        `[VercelWifService] FATAL: WIF Provider Resource Name (GCP_WORKLOAD_IDENTITY_PROVIDER) untuk ${this.projectId || LEGACY_PROJECT_ID} belum disetel (BELUM TERVERIFIKASI).`
      );
    }
    if (!isValidWifProviderResourceName(wifProvider)) {
      throw new Error(
        `[VercelWifService] FATAL: WIF Provider Resource Name tidak valid ("${wifProvider}"). ` +
        `Wajib menggunakan format "//iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}".`
      );
    }

    // F1-R7: Validasi Production Lock secara menyeluruh atas projectId, serviceAccountEmail, dan wifProvider (termasuk override)
    this.assertTargetAccessAllowed(
      this.projectId,
      this.serviceAccountEmail,
      this.allowProductionTarget,
      wifProvider,
      options?.validationPolicy?.expectedSubject
    );

    // 1. Ambil & validasi OIDC token aktif TERLEBIH DAHULU sebelum membaca cache
    const { oidcToken, oidcPayload, effectivePolicy, policyFingerprint } =
      await this.resolveAndValidateOidcForRequest({
        oidcToken: options?.oidcToken,
        reqHeaders: options?.reqHeaders,
        wifProvider,
        validationPolicy: options?.validationPolicy,
      });

    const now = Date.now();
    const tokenFp = this.computeTokenFingerprint(oidcToken);
    const cacheKey = `${wifProvider}::${this.projectId || ''}::${policyFingerprint}::${tokenFp}`;
    const cached = this.stsTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.accessToken;
    }

    try {
      const stsResult = await exchangeOidcForGoogleStsTokenDetailed({
        oidcToken,
        wifAudience: wifProvider,
        oidcValidationPolicy: effectivePolicy,
        allowProductionTarget: this.allowProductionTarget,
        projectId: this.projectId,
        serviceAccountEmail: this.serviceAccountEmail,
        oidcIssuer: effectivePolicy?.expectedIssuer ?? this.oidcIssuer,
        oidcAudience: effectivePolicy?.expectedAudience ?? this.oidcAudience,
        expectedSubject: effectivePolicy?.expectedSubject ?? this.expectedSubject,
        fetchFn: this.fetchFn,
      });

      const boundedExpiresAt = this.computeBoundedExpiryMs({
        nowMs: now,
        oidcPayload,
        upstreamExpireMs: stsResult.expiresAtMs,
      });
      if (boundedExpiresAt > now) {
        this.stsTokenCache.set(cacheKey, {
          accessToken: stsResult.accessToken,
          expiresAt: boundedExpiresAt,
        });
      }

      return stsResult.accessToken;
    } catch (err: any) {
      throw new Error(redactWifSecrets(err?.message || err, [oidcToken]));
    }
  }

  /**
   * Melakukan impersonasi Service Account untuk mendapatkan Service Account Access Token.
   * Wajib mengambil & memvalidasi OIDC token terlebih dahulu sebelum membaca saTokenCache (zero 'ambient' key).
   */
  public async getImpersonatedServiceAccountToken(options?: {
    oidcToken?: string;
    reqHeaders?: OidcRequestHeaders;
    serviceAccountEmail?: string;
    wifAudience?: string;
    wifProviderResourceName?: string;
    validationPolicy?: VercelOidcValidationPolicy;
  }): Promise<string> {
    assertNoSandboxAdcOrStaticPrivateKey();

    const serviceAccountEmail = options?.serviceAccountEmail || this.serviceAccountEmail;
    if (!serviceAccountEmail) {
      throw new Error('[VercelWifService] FATAL: Service Account Email (FIREBASE_SERVICE_ACCOUNT_EMAIL) belum disetel.');
    }

    const wifProvider = options?.wifProviderResourceName || options?.wifAudience || this.wifProviderResourceName || '';
    if (!wifProvider) {
      throw new Error(
        `[VercelWifService] FATAL: WIF Provider Resource Name (GCP_WORKLOAD_IDENTITY_PROVIDER) untuk ${this.projectId || LEGACY_PROJECT_ID} belum disetel (BELUM TERVERIFIKASI).`
      );
    }
    if (!isValidWifProviderResourceName(wifProvider)) {
      throw new Error(
        `[VercelWifService] FATAL: WIF Provider Resource Name tidak valid ("${wifProvider}").`
      );
    }

    this.assertTargetAccessAllowed(
      this.projectId,
      serviceAccountEmail,
      this.allowProductionTarget,
      wifProvider,
      options?.validationPolicy?.expectedSubject
    );

    // 1. Ambil & validasi OIDC token aktif TERLEBIH DAHULU sebelum membaca saTokenCache
    const { oidcToken, oidcPayload, effectivePolicy, policyFingerprint } =
      await this.resolveAndValidateOidcForRequest({
        oidcToken: options?.oidcToken,
        reqHeaders: options?.reqHeaders,
        wifProvider,
        serviceAccountEmail,
        validationPolicy: options?.validationPolicy,
      });

    const now = Date.now();
    const tokenFp = this.computeTokenFingerprint(oidcToken);
    const cacheKey = `${wifProvider}::${serviceAccountEmail}::${this.projectId || ''}::${policyFingerprint}::${tokenFp}`;
    const cached = this.saTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.accessToken;
    }

    const stsAccessToken = await this.getGoogleStsAccessToken({
      oidcToken,
      wifProviderResourceName: wifProvider,
      validationPolicy: effectivePolicy,
    });
    try {
      const saResult = await impersonateServiceAccountDetailed({
        stsAccessToken,
        serviceAccountEmail,
        allowProductionTarget: this.allowProductionTarget,
        projectId: this.projectId,
        wifProviderResourceName: wifProvider,
        fetchFn: this.fetchFn,
      });

      const boundedExpiresAt = this.computeBoundedExpiryMs({
        nowMs: now,
        oidcPayload,
        upstreamExpireMs: saResult.expiresAtMs,
      });
      if (boundedExpiresAt > now) {
        this.saTokenCache.set(cacheKey, {
          accessToken: saResult.accessToken,
          expiresAt: boundedExpiresAt,
        });
      }

      return saResult.accessToken;
    } catch (err: any) {
      throw new Error(redactWifSecrets(err?.message || err, [stsAccessToken, oidcToken]));
    }
  }

  /**
   * Menerbitkan Firebase Custom Token yang ditandatangani via IAM signBlob secara keyless.
   */
  public async issueFirebaseCustomToken(params: {
    uid: string;
    claims: Record<string, any>;
    oidcToken?: string;
    reqHeaders?: OidcRequestHeaders;
    validationPolicy?: VercelOidcValidationPolicy;
  }): Promise<string> {
    assertNoSandboxAdcOrStaticPrivateKey();
    this.assertTargetAccessAllowed(
      this.projectId,
      this.serviceAccountEmail,
      this.allowProductionTarget,
      this.wifProviderResourceName
    );

    const policy = resolveEffectiveOidcValidationPolicy({
      policy: params.validationPolicy ?? this.oidcValidationPolicy,
      oidcIssuer: this.oidcIssuer,
      oidcAudience: this.oidcAudience,
      expectedSubject: this.expectedSubject,
      projectId: this.projectId,
      serviceAccountEmail: this.serviceAccountEmail,
      wifProviderResourceName: this.wifProviderResourceName,
      allowProductionTarget: this.allowProductionTarget,
    });
    const config: WifSignerConfig = {
      wifProviderResourceName: this.wifProviderResourceName,
      wifAudience: this.wifProviderResourceName,
      oidcAudience: policy?.expectedAudience ?? this.oidcAudience,
      oidcIssuer: policy?.expectedIssuer ?? this.oidcIssuer,
      expectedSubject: policy?.expectedSubject ?? this.expectedSubject,
      oidcValidationPolicy: policy,
      serviceAccountEmail: this.serviceAccountEmail,
      projectId: this.projectId,
      allowProductionTarget: this.allowProductionTarget,
      fetchFn: this.fetchFn,
      sdkGetVercelOidcToken: this.sdkGetVercelOidcToken,
      sdkExchangeVercelOidcToken: this.sdkExchangeVercelOidcToken,
    };

    const resolvedOidc =
      params.oidcToken !== undefined
        ? params.oidcToken
        : params.reqHeaders
          ? await this.getVercelOidcToken({
              reqHeaders: params.reqHeaders,
              oidcAudience: config.oidcAudience,
              validationPolicy: policy,
            })
          : undefined;

    return await generateFirebaseCustomTokenKeyless({
      uid: params.uid,
      claims: params.claims,
      config,
      oidcToken: resolvedOidc,
      fetchFn: this.fetchFn,
    });
  }

  /**
   * Menghapus cache token lokal.
   */
  public clearCache(): void {
    this.stsTokenCache.clear();
    this.saTokenCache.clear();
  }
}

// Lazy singleton initialization (Remediasi F-05 & F1-R6): tidak mengeksekusi constructor saat module import
// agar tidak menimbulkan import-time side effect, sambil menjaga kompatibilitas instanceof, prototype, dan identitas method.
let lazyVercelWifServiceInstance: VercelWifTokenService | null = null;
const boundMethodCache = new WeakMap<VercelWifTokenService, Map<PropertyKey, Function>>();

export function getVercelWifService(): VercelWifTokenService {
  if (!lazyVercelWifServiceInstance) {
    lazyVercelWifServiceInstance = new VercelWifTokenService();
  }
  return lazyVercelWifServiceInstance;
}

export function resetLazyVercelWifServiceForTest(): void {
  lazyVercelWifServiceInstance = null;
}

export const vercelWifService: VercelWifTokenService = new Proxy(
  {} as VercelWifTokenService,
  {
    get(_target, prop, _receiver) {
      const instance = getVercelWifService();
      const value = Reflect.get(instance, prop, instance);
      if (typeof value === 'function') {
        let perInstanceCache = boundMethodCache.get(instance);
        if (!perInstanceCache) {
          perInstanceCache = new Map<PropertyKey, Function>();
          boundMethodCache.set(instance, perInstanceCache);
        }
        let bound = perInstanceCache.get(prop);
        if (!bound) {
          const newlyBound: Function = value.bind(instance);
          perInstanceCache.set(prop, newlyBound);
          bound = newlyBound;
        }
        return bound;
      }
      return value;
    },
    set(_target, prop, value) {
      const instance = getVercelWifService();
      return Reflect.set(instance, prop, value, instance);
    },
    has(_target, prop) {
      const instance = getVercelWifService();
      return Reflect.has(instance, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(getVercelWifService());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getVercelWifService(), prop);
    },
    getPrototypeOf() {
      return VercelWifTokenService.prototype;
    },
  }
);

