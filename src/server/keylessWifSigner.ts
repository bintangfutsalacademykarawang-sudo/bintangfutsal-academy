/**
 * BFA HUB — KEYLESS WORKLOAD IDENTITY FEDERATION (WIF) SIGNER
 * Mode: VERCEL OIDC -> GOOGLE STS -> SERVICE ACCOUNT IMPERSONATION -> IAM signBlob
 *
 * Mengimplementasikan alur keyless autentikasi resmi:
 * 1. Pengambilan Vercel OIDC Token via @vercel/oidc (getVercelOidcToken) atau header runtime.
 * 2. Validasi struktur JWT & klaim OIDC (iss, aud, sub, exp, environment) secara fail-closed.
 * 3. Penukaran OIDC Token dengan Google Federated Access Token via Google STS.
 * 4. Impersonasi Service Account BFA HUB via IAM Credentials API (generateAccessToken).
 * 5. Penandatanganan JWT Custom Token Firebase secara kriptografis via IAM Credentials API (signBlob).
 *
 * KEAMANAN:
 * - Tidak ada kunci privat (private key) yang disimpan di file repositori atau memory permanen.
 * - Eksekusi per-request strictly in-memory (bebas race condition antar-request serverless).
 * - Menolak input token dari parameter request/URL (hanya dari API runtime Vercel resmi).
 * - Redaksi otomatis agar token OIDC/STS/SA tidak pernah bocor di pesan error atau log.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { getVercelOidcToken, exchangeVercelOidcToken } from '@vercel/oidc';

export type OidcRequestHeaders = Record<string, string | string[] | undefined>;

export const PRODUCTION_WIF_CONSTANTS = {
  projectId: 'bfa-hub-production-2026',
  projectNumber: '623536708923',
  serviceAccountEmail: 'bfa-backend@bfa-hub-production-2026.iam.gserviceaccount.com',
  workloadIdentityPoolId: 'bfa-vercel-production',
  workloadIdentityProviderId: 'vercel-bfa-production',
  wifProviderResourceName:
    '//iam.googleapis.com/projects/623536708923/locations/global/workloadIdentityPools/bfa-vercel-production/providers/vercel-bfa-production',
  oidcIssuer: 'https://oidc.vercel.com/bfa6',
  oidcAudience: 'https://vercel.com/bfa6',
  expectedSubject: 'owner:bfa6:project:bintangfutsal2026:environment:production',
  databaseId: 'ai-studio-bfahubbintangfut-e02d4f35-ecd3-486e-9ee5-9fa5b9a78283',
  subjectVerifiedInRepo: false as const,
} as const;

const WIF_PROVIDER_RESOURCE_REGEX =
  /^\/\/iam\.googleapis\.com\/projects\/[A-Za-z0-9_-]+\/locations\/global\/workloadIdentityPools\/[A-Za-z0-9._-]+\/providers\/[A-Za-z0-9._-]+$/;

const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;

const oidcRequestHeadersStorage = new AsyncLocalStorage<OidcRequestHeaders>();

/**
 * Menjalankan callback handler dalam konteks request-scoped OIDC headers
 * agar token x-vercel-oidc-token terisolasi penuh antar-request konkuren.
 */
export function runWithOidcRequestHeaders<T>(reqHeaders: OidcRequestHeaders | undefined, fn: () => T): T {
  if (!reqHeaders) return fn();
  return oidcRequestHeadersStorage.run(reqHeaders, fn);
}

export function getActiveOidcRequestHeaders(): OidcRequestHeaders | undefined {
  return oidcRequestHeadersStorage.getStore();
}

export interface VercelOidcJwtPayload {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  environment?: string;
  owner?: string;
  owner_id?: string;
  project?: string;
  project_id?: string;
  [key: string]: unknown;
}

export interface VercelOidcValidationPolicy {
  expectedIssuer?: string;
  expectedAudience?: string;
  expectedSubject?: string;
  allowedSubjects?: string[];
  requireExpectedSubject?: boolean;
  requiredEnvironment?: 'production' | 'preview' | 'development';
  rejectPreviewAndDev?: boolean;
  clockSkewSec?: number;
  requireExpiration?: boolean;
}

export type OidcValidationErrorCode =
  | 'OIDC_TOKEN_EMPTY'
  | 'OIDC_TOKEN_MALFORMED'
  | 'OIDC_TOKEN_EXPIRED'
  | 'OIDC_TOKEN_NOT_YET_VALID'
  | 'OIDC_INVALID_ISSUER'
  | 'OIDC_INVALID_AUDIENCE'
  | 'OIDC_ENVIRONMENT_REJECTED'
  | 'OIDC_UNKNOWN_SUBJECT'
  | 'OIDC_UNTRUSTED_HEADER'
  | 'OIDC_AUDIENCE_EXCHANGE_FAILED';

export class OidcValidationError extends Error {
  public readonly code: OidcValidationErrorCode;

  constructor(code: OidcValidationErrorCode, message: string) {
    super(redactWifSecrets(message));
    this.name = 'OidcValidationError';
    this.code = code;
  }
}

export interface WifSignerConfig {
  wifProviderResourceName?: string; // //iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}
  wifAudience?: string; // Alias kompatibilitas untuk wifProviderResourceName (wajib diawali //iam.googleapis.com/)
  oidcAudience?: string; // Audien OIDC token Vercel (mis. https://vercel.com/bfa6), TERPISAH dari wifProviderResourceName
  oidcIssuer?: string; // Issuer OIDC token Vercel (mis. https://oidc.vercel.com/bfa6)
  expectedSubject?: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
  serviceAccountEmail?: string;
  projectId?: string;
  allowProductionTarget?: boolean;
  fetchFn?: typeof fetch;
  sdkGetVercelOidcToken?: (options?: { audience?: string }) => Promise<string>;
  sdkExchangeVercelOidcToken?: (options: { token: string; audience?: string; skipCache?: boolean }) => Promise<string>;
}

/**
 * Redaksi ketat terhadap token JWT, Google access token, Bearer header, private key,
 * maupun nilai token eksplisit agar tidak pernah bocor ke log atau pesan error.
 */
export function redactWifSecrets(input: unknown, extraSecrets: Array<string | undefined | null> = []): string {
  let sanitized = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input ?? '');

  for (const secret of extraSecrets) {
    if (secret && secret.trim().length >= 6) {
      const trimmed = secret.trim();
      sanitized = sanitized.split(trimmed).join('[REDACTED_SECRET]');
    }
  }

  return sanitized
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/"private_key"\s*:\s*"[^"]+"/gi, '"private_key":"[REDACTED]"')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_GOOGLE_ACCESS_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT_TOKEN]');
}

export function isValidWifProviderResourceName(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  return WIF_PROVIDER_RESOURCE_REGEX.test(value.trim());
}

export function isProductionWifProviderResourceName(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(
    trimmed === PRODUCTION_WIF_CONSTANTS.wifProviderResourceName ||
    trimmed.includes(`/projects/${PRODUCTION_WIF_CONSTANTS.projectNumber}/`) ||
    trimmed.includes(`/workloadIdentityPools/${PRODUCTION_WIF_CONSTANTS.workloadIdentityPoolId}/`)
  );
}

export function isProductionServiceAccountEmail(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(
    trimmed === PRODUCTION_WIF_CONSTANTS.serviceAccountEmail ||
    trimmed.includes(PRODUCTION_WIF_CONSTANTS.projectId)
  );
}

export function isProductionWifContext(params?: {
  projectId?: string;
  serviceAccountEmail?: string;
  wifProviderResourceName?: string;
  allowProductionTarget?: boolean;
  vercelEnv?: string;
}): boolean {
  const vercelEnv = (params?.vercelEnv ?? process.env.VERCEL_ENV)?.trim().toLowerCase();
  const wif = params?.wifProviderResourceName?.trim();
  const sa = params?.serviceAccountEmail?.trim();
  return Boolean(
    vercelEnv === 'production' ||
    params?.allowProductionTarget ||
    params?.projectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    sa === PRODUCTION_WIF_CONSTANTS.serviceAccountEmail ||
    wif === PRODUCTION_WIF_CONSTANTS.wifProviderResourceName ||
    (wif && wif.includes(`/projects/${PRODUCTION_WIF_CONSTANTS.projectNumber}/`))
  );
}

export function resolveEffectiveOidcValidationPolicy(params: {
  policy?: VercelOidcValidationPolicy;
  oidcIssuer?: string;
  oidcAudience?: string;
  expectedSubject?: string;
  projectId?: string;
  serviceAccountEmail?: string;
  wifProviderResourceName?: string;
  allowProductionTarget?: boolean;
  vercelEnv?: string;
}): VercelOidcValidationPolicy | undefined {
  const isProdContext = isProductionWifContext(params);
  const targetsProdDestination = Boolean(
    params.allowProductionTarget ||
    params.projectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    params.serviceAccountEmail === PRODUCTION_WIF_CONSTANTS.serviceAccountEmail ||
    params.wifProviderResourceName === PRODUCTION_WIF_CONSTANTS.wifProviderResourceName ||
    params.wifProviderResourceName?.includes(`/projects/${PRODUCTION_WIF_CONSTANTS.projectNumber}/`)
  );

  const base = params.policy;
  const hasAnySignal = Boolean(
    base ||
    params.oidcIssuer ||
    params.oidcAudience ||
    params.expectedSubject ||
    isProdContext
  );

  if (!hasAnySignal) {
    return undefined;
  }

  const explicitSubject =
    base?.expectedSubject !== undefined
      ? base.expectedSubject
      : params.expectedSubject !== undefined
        ? params.expectedSubject
        : targetsProdDestination
          ? process.env.VERCEL_OIDC_EXPECTED_SUB
          : undefined;

  const explicitIssuer =
    base?.expectedIssuer !== undefined
      ? base.expectedIssuer
      : params.oidcIssuer !== undefined
        ? params.oidcIssuer
        : targetsProdDestination
          ? process.env.VERCEL_OIDC_ISSUER
          : undefined;

  const explicitAudience =
    base?.expectedAudience !== undefined
      ? base.expectedAudience
      : params.oidcAudience !== undefined
        ? params.oidcAudience
        : targetsProdDestination
          ? process.env.VERCEL_OIDC_AUDIENCE
          : undefined;

  if (targetsProdDestination) {
    if (explicitIssuer === undefined) {
      if (params.allowProductionTarget) {
        throw new OidcValidationError(
          'OIDC_INVALID_ISSUER',
          `VERCEL_OIDC_ISSUER / oidcIssuer wajib disetel secara eksplisit pada Production (wajib "${PRODUCTION_WIF_CONSTANTS.oidcIssuer}"). Fallback diam-diam ke konstanta ditolak.`
        );
      }
    } else {
      const normalizedIssuer = explicitIssuer.trim();
      if (!normalizedIssuer || normalizedIssuer !== PRODUCTION_WIF_CONSTANTS.oidcIssuer) {
        throw new OidcValidationError(
          'OIDC_INVALID_ISSUER',
          `Konfigurasi oidcIssuer Production tidak valid ("${normalizedIssuer || '<kosong>'}"). Wajib "${PRODUCTION_WIF_CONSTANTS.oidcIssuer}".`
        );
      }
    }

    if (explicitAudience === undefined) {
      if (params.allowProductionTarget) {
        throw new OidcValidationError(
          'OIDC_INVALID_AUDIENCE',
          `VERCEL_OIDC_AUDIENCE / oidcAudience wajib disetel secara eksplisit pada Production (wajib "${PRODUCTION_WIF_CONSTANTS.oidcAudience}"). Fallback diam-diam ke konstanta ditolak.`
        );
      }
    } else {
      const normalizedAudience = explicitAudience.trim();
      if (!normalizedAudience || normalizedAudience !== PRODUCTION_WIF_CONSTANTS.oidcAudience) {
        throw new OidcValidationError(
          'OIDC_INVALID_AUDIENCE',
          `Konfigurasi oidcAudience Production tidak valid ("${normalizedAudience || '<kosong>'}"). Wajib "${PRODUCTION_WIF_CONSTANTS.oidcAudience}".`
        );
      }
    }

    if (explicitSubject === undefined) {
      if (params.allowProductionTarget) {
        throw new OidcValidationError(
          'OIDC_UNKNOWN_SUBJECT',
          `VERCEL_OIDC_EXPECTED_SUB / expectedSubject wajib disetel secara eksplisit pada Production (wajib "${PRODUCTION_WIF_CONSTANTS.expectedSubject}"). Fallback diam-diam ke konstanta ditolak.`
        );
      }
    } else {
      const normalizedExplicit = explicitSubject.trim();
      if (!normalizedExplicit || normalizedExplicit !== PRODUCTION_WIF_CONSTANTS.expectedSubject) {
        throw new OidcValidationError(
          'OIDC_UNKNOWN_SUBJECT',
          `Konfigurasi expectedSubject Production tidak valid ("${normalizedExplicit || '<kosong>'}"). Wajib "${PRODUCTION_WIF_CONSTANTS.expectedSubject}".`
        );
      }
    }
  }

  const resolvedExpectedSubject = explicitSubject?.trim() || undefined;
  const resolvedExpectedIssuer = explicitIssuer?.trim() || undefined;
  const resolvedExpectedAudience = explicitAudience?.trim() || undefined;

  const effective: VercelOidcValidationPolicy = {
    ...(base || {}),
    expectedIssuer: resolvedExpectedIssuer,
    expectedAudience: resolvedExpectedAudience,
    expectedSubject: resolvedExpectedSubject,
  };

  if (isProdContext || targetsProdDestination) {
    effective.rejectPreviewAndDev = true;
    effective.requiredEnvironment = 'production';
    effective.requireExpectedSubject = Boolean(targetsProdDestination || base?.requireExpectedSubject);
  }

  return effective;
}

export function base64UrlEncode(input: string | Buffer): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function base64UrlDecodeToUtf8(segment: string): string {
  if (!segment || !BASE64URL_SEGMENT_REGEX.test(segment)) {
    throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Segmen JWT bukan base64url yang valid.');
  }
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64').toString('utf8');
}

/**
 * Mem-parse JWT Vercel OIDC tanpa memercayai signature-nya secara lokal (signature diverifikasi oleh Google STS + JWKS Vercel),
 * namun memastikan format 3 segmen base64url valid serta header & payload JSON dapat dibaca dengan aman.
 */
export function parseVercelOidcToken(token: string): {
  header: Record<string, unknown>;
  payload: VercelOidcJwtPayload;
} {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new OidcValidationError('OIDC_TOKEN_EMPTY', 'Vercel OIDC token kosong.');
  }
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3) {
    throw new OidcValidationError(
      'OIDC_TOKEN_MALFORMED',
      'Format Vercel OIDC token tidak valid (harus JWT 3 bagian header.payload.signature).'
    );
  }

  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!sigSeg || !BASE64URL_SEGMENT_REGEX.test(sigSeg)) {
    throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Signature JWT Vercel OIDC tidak valid atau kosong.');
  }

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(base64UrlDecodeToUtf8(headerSeg));
    payload = JSON.parse(base64UrlDecodeToUtf8(payloadSeg));
  } catch (err: any) {
    if (err instanceof OidcValidationError) throw err;
    throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Header atau payload Vercel OIDC JWT bukan JSON valid.');
  }

  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Header Vercel OIDC JWT tidak valid.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Payload Vercel OIDC JWT tidak valid.');
  }

  return {
    header: header as Record<string, unknown>,
    payload: payload as VercelOidcJwtPayload,
  };
}

/**
 * Mengekstrak environment dari klaim `environment` atau pola `sub` Vercel OIDC (`owner:...:project:...:environment:<env>`).
 */
export function extractVercelOidcEnvironment(payload: VercelOidcJwtPayload): string | null {
  if (typeof payload.environment === 'string' && payload.environment.trim().length > 0) {
    return payload.environment.trim().toLowerCase();
  }
  if (typeof payload.sub === 'string') {
    const match = payload.sub.match(/(?:^|:)environment:([a-zA-Z0-9_-]+)$/);
    if (match && match[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/**
 * Validasi ketat klaim OIDC Vercel (fail-closed) sebelum dikirim ke Google STS.
 */
export function validateVercelOidcToken(
  token: string,
  policy: VercelOidcValidationPolicy = {}
): VercelOidcJwtPayload {
  const { payload } = parseVercelOidcToken(token);
  const clockSkewSec = policy.clockSkewSec ?? 30;
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Validasi expiration (exp) dan not-before (nbf)
  if (policy.requireExpiration !== false) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new OidcValidationError('OIDC_TOKEN_MALFORMED', 'Klaim exp pada Vercel OIDC token tidak tersedia atau tidak valid.');
    }
    if (payload.exp + clockSkewSec <= nowSec) {
      throw new OidcValidationError('OIDC_TOKEN_EXPIRED', 'Vercel OIDC token telah kedaluwarsa.');
    }
  }
  if (typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) && payload.nbf - clockSkewSec > nowSec) {
    throw new OidcValidationError('OIDC_TOKEN_NOT_YET_VALID', 'Vercel OIDC token belum aktif (nbf di masa depan).');
  }

  // 2. Validasi Issuer (iss)
  const iss = typeof payload.iss === 'string' ? payload.iss.trim() : '';
  if (!iss) {
    throw new OidcValidationError('OIDC_INVALID_ISSUER', 'Klaim iss pada Vercel OIDC token kosong.');
  }
  if (policy.expectedIssuer) {
    if (iss !== policy.expectedIssuer.trim()) {
      throw new OidcValidationError(
        'OIDC_INVALID_ISSUER',
        `Issuer OIDC tidak cocok: "${iss}" (wajib "${policy.expectedIssuer.trim()}").`
      );
    }
  } else if (iss !== 'https://oidc.vercel.com' && !iss.startsWith('https://oidc.vercel.com/')) {
    throw new OidcValidationError(
      'OIDC_INVALID_ISSUER',
      `Issuer OIDC bukan domain resmi Vercel: "${iss}".`
    );
  }

  // 3. Validasi Audience (aud)
  if (policy.expectedAudience) {
    const expectedAud = policy.expectedAudience.trim();
    const audList = Array.isArray(payload.aud)
      ? payload.aud.filter((v): v is string => typeof v === 'string').map((v) => v.trim())
      : typeof payload.aud === 'string'
        ? [payload.aud.trim()]
        : [];
    if (!audList.includes(expectedAud)) {
      throw new OidcValidationError(
        'OIDC_INVALID_AUDIENCE',
        `Audience OIDC tidak cocok (wajib "${expectedAud}").`
      );
    }
  }

  // 4. Validasi Subject (sub) & Environment
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub) {
    throw new OidcValidationError('OIDC_UNKNOWN_SUBJECT', 'Klaim sub pada Vercel OIDC token kosong atau tidak ditemukan.');
  }

  const detectedEnv = extractVercelOidcEnvironment(payload);
  if (policy.rejectPreviewAndDev || policy.requiredEnvironment === 'production') {
    if (detectedEnv === 'preview' || detectedEnv === 'development') {
      throw new OidcValidationError(
        'OIDC_ENVIRONMENT_REJECTED',
        `Subject OIDC dari environment "${detectedEnv}" ditolak; Production hanya mengizinkan environment "production".`
      );
    }
    if (policy.requiredEnvironment && detectedEnv !== policy.requiredEnvironment) {
      throw new OidcValidationError(
        'OIDC_ENVIRONMENT_REJECTED',
        `Environment OIDC "${detectedEnv ?? 'unknown'}" tidak cocok dengan target wajib "${policy.requiredEnvironment}".`
      );
    }
  } else if (policy.requiredEnvironment && detectedEnv !== policy.requiredEnvironment) {
    throw new OidcValidationError(
      'OIDC_ENVIRONMENT_REJECTED',
      `Environment OIDC "${detectedEnv ?? 'unknown'}" tidak cocok dengan target wajib "${policy.requiredEnvironment}".`
    );
  }

  if (policy.requireExpectedSubject) {
    const hasExpected = typeof policy.expectedSubject === 'string' && policy.expectedSubject.trim().length > 0;
    const hasAllowList = Array.isArray(policy.allowedSubjects) && policy.allowedSubjects.length > 0;
    if (!hasExpected && !hasAllowList) {
      throw new OidcValidationError(
        'OIDC_UNKNOWN_SUBJECT',
        'Policy OIDC Production mewajibkan expectedSubject yang valid (fail-closed).'
      );
    }
  }

  if (policy.expectedSubject && sub !== policy.expectedSubject.trim()) {
    throw new OidcValidationError(
      'OIDC_UNKNOWN_SUBJECT',
      `Subject OIDC "${sub}" tidak cocok dengan subject yang diizinkan.`
    );
  }

  if (policy.allowedSubjects && policy.allowedSubjects.length > 0 && !policy.allowedSubjects.includes(sub)) {
    throw new OidcValidationError(
      'OIDC_UNKNOWN_SUBJECT',
      `Subject OIDC "${sub}" tidak termasuk dalam daftar subject Production yang diizinkan.`
    );
  }

  return payload;
}

function readOidcHeaderValue(headers?: OidcRequestHeaders): string | null {
  if (!headers) return null;
  const direct = headers['x-vercel-oidc-token'];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  if (Array.isArray(direct) && direct.length > 0 && typeof direct[0] === 'string' && direct[0].trim().length > 0) {
    return direct[0].trim();
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'x-vercel-oidc-token') {
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
      if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string' && v[0].trim().length > 0) return v[0].trim();
    }
  }
  return null;
}

function extractTokenAudienceList(payload: VercelOidcJwtPayload): string[] {
  if (Array.isArray(payload.aud)) {
    return payload.aud.filter((v): v is string => typeof v === 'string').map((v) => v.trim());
  }
  if (typeof payload.aud === 'string' && payload.aud.trim().length > 0) {
    return [payload.aud.trim()];
  }
  return [];
}

/**
 * 1. Mengambil Vercel OIDC token secara request-scoped dari @vercel/oidc (termasuk exchange audience),
 *    header runtime Vercel terpercaya (`VERCEL === '1'`), AsyncLocalStorage request aktif, atau `VERCEL_OIDC_TOKEN` CLI.
 *    Header HTTP di luar runtime Vercel ditolak fail-closed kecuali `allowHeaderOutsideVercel === true`.
 */
export async function getRuntimeVercelOidcToken(options?: {
  reqHeaders?: OidcRequestHeaders;
  oidcAudience?: string;
  allowHeaderOutsideVercel?: boolean;
  validationPolicy?: VercelOidcValidationPolicy;
  sdkGetVercelOidcToken?: (opts?: { audience?: string }) => Promise<string>;
  sdkExchangeVercelOidcToken?: (opts: { token: string; audience?: string; skipCache?: boolean }) => Promise<string>;
}): Promise<string | null> {
  const isVercelRuntime = process.env.VERCEL === '1';
  const allowHeaderOutsideVercel = options?.allowHeaderOutsideVercel === true;
  const canTrustHttpHeaders = isVercelRuntime || allowHeaderOutsideVercel;

  const explicitHeaderToken = readOidcHeaderValue(options?.reqHeaders);
  const scopedHeaderToken = readOidcHeaderValue(oidcRequestHeadersStorage.getStore());

  // Fail-closed: tolak spoofing header x-vercel-oidc-token di luar runtime Vercel resmi
  if (!canTrustHttpHeaders && (explicitHeaderToken || scopedHeaderToken)) {
    throw new OidcValidationError(
      'OIDC_UNTRUSTED_HEADER',
      'Header x-vercel-oidc-token ditolak di luar runtime Vercel resmi (fail-closed).'
    );
  }

  const effectivePolicy = resolveEffectiveOidcValidationPolicy({
    policy: options?.validationPolicy,
    oidcAudience: options?.oidcAudience,
  });

  const resolvedOidcAudience =
    (options?.oidcAudience ?? effectivePolicy?.expectedAudience ?? process.env.VERCEL_OIDC_AUDIENCE)?.trim() ||
    undefined;

  const sdkGetFn = options?.sdkGetVercelOidcToken ?? getVercelOidcToken;
  const sdkExchangeFn = options?.sdkExchangeVercelOidcToken ?? exchangeVercelOidcToken;

  let resolvedToken: string | null = null;
  let fromSdkAudienceCall = false;

  // A. Prioritaskan API resmi @vercel/oidc bila berjalan di Vercel runtime atau injeksi SDK test
  if (isVercelRuntime || options?.sdkGetVercelOidcToken) {
    try {
      const token = resolvedOidcAudience
        ? await sdkGetFn({ audience: resolvedOidcAudience })
        : await sdkGetFn();
      if (token && typeof token === 'string' && token.trim().length > 0) {
        resolvedToken = token.trim();
        fromSdkAudienceCall = Boolean(resolvedOidcAudience);
      }
    } catch (sdkErr: any) {
      const errName = String(sdkErr?.name || '');
      const errMsg = String(sdkErr?.message || sdkErr || '');
      const isMissingContext =
        errName === 'AccessTokenMissingError' ||
        errMsg.includes('header is missing') ||
        errMsg.includes('OIDC token');
      if (resolvedOidcAudience && !isMissingContext) {
        throw new OidcValidationError(
          'OIDC_AUDIENCE_EXCHANGE_FAILED',
          redactWifSecrets(
            `Gagal menukar Vercel OIDC token untuk audience "${resolvedOidcAudience}": ${errMsg}`
          )
        );
      }
      if (!isMissingContext && options?.sdkGetVercelOidcToken) {
        throw sdkErr;
      }
    }
  }

  // B. Header runtime Vercel terpercaya (explicit reqHeaders atau AsyncLocalStorage per-request)
  if (!resolvedToken && canTrustHttpHeaders) {
    if (explicitHeaderToken) {
      resolvedToken = explicitHeaderToken;
    } else if (scopedHeaderToken) {
      resolvedToken = scopedHeaderToken;
    }
  }

  // C. Fallback ke environment variable VERCEL_OIDC_TOKEN (untuk local CLI `vercel env pull` / test)
  if (!resolvedToken && process.env.VERCEL_OIDC_TOKEN && process.env.VERCEL_OIDC_TOKEN.trim().length > 0) {
    resolvedToken = process.env.VERCEL_OIDC_TOKEN.trim();
  }

  if (!resolvedToken) {
    return null;
  }

  // D. Jika resolvedOidcAudience dikonfigurasi, pastikan klaim `aud` sesuai atau lakukan exchange via @vercel/oidc
  if (resolvedOidcAudience) {
    const { payload } = parseVercelOidcToken(resolvedToken);
    const currentAudiences = extractTokenAudienceList(payload);

    if (!currentAudiences.includes(resolvedOidcAudience)) {
      if (fromSdkAudienceCall) {
        throw new OidcValidationError(
          'OIDC_AUDIENCE_EXCHANGE_FAILED',
          `Token dari @vercel/oidc tidak memiliki klaim audience "${resolvedOidcAudience}".`
        );
      }
      try {
        const exchanged = await sdkExchangeFn({
          token: resolvedToken,
          audience: resolvedOidcAudience,
        });
        if (!exchanged || typeof exchanged !== 'string' || !exchanged.trim()) {
          throw new Error('Token hasil audience exchange kosong.');
        }
        resolvedToken = exchanged.trim();
        const { payload: exchangedPayload } = parseVercelOidcToken(resolvedToken);
        const exchangedAudiences = extractTokenAudienceList(exchangedPayload);
        if (!exchangedAudiences.includes(resolvedOidcAudience)) {
          throw new OidcValidationError(
            'OIDC_INVALID_AUDIENCE',
            `Audience OIDC hasil exchange tidak cocok (wajib "${resolvedOidcAudience}").`
          );
        }
      } catch (exchangeErr: any) {
        if (exchangeErr instanceof OidcValidationError) {
          throw exchangeErr;
        }
        throw new OidcValidationError(
          'OIDC_AUDIENCE_EXCHANGE_FAILED',
          redactWifSecrets(
            `Gagal menukar Vercel OIDC token ke audience "${resolvedOidcAudience}": ${exchangeErr?.message || exchangeErr}`,
            [resolvedToken]
          )
        );
      }
    }
  }

  if (effectivePolicy) {
    validateVercelOidcToken(resolvedToken, effectivePolicy);
  }

  return resolvedToken;
}

async function parseJsonResponseSafely(res: Response): Promise<{ parsed: any; rawText: string }> {
  const rawText = await res.text();
  if (!rawText) return { parsed: {}, rawText: '' };
  try {
    return { parsed: JSON.parse(rawText), rawText };
  } catch {
    return { parsed: null, rawText };
  }
}

export interface ExchangedAccessTokenResult {
  accessToken: string;
  expiresAtMs?: number;
}

/**
 * 2. Menukarkan Vercel OIDC Token dengan Google Federated Access Token via Google Security Token Service (STS)
 *    beserta metadata waktu kedaluwarsa untuk TTL cache yang aman.
 */
export async function exchangeOidcForGoogleStsTokenDetailed(params: {
  oidcToken: string;
  wifAudience: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
  allowProductionTarget?: boolean;
  projectId?: string;
  serviceAccountEmail?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  expectedSubject?: string;
  fetchFn?: typeof fetch;
}): Promise<ExchangedAccessTokenResult> {
  const { oidcToken, wifAudience, oidcValidationPolicy, fetchFn = fetch } = params;

  if (!oidcToken || !oidcToken.trim()) {
    throw new Error('Vercel OIDC token kosong atau tidak valid.');
  }
  if (!wifAudience || !wifAudience.trim() || !isValidWifProviderResourceName(wifAudience)) {
    throw new Error(
      `WIF Audience tidak valid: "${wifAudience}". Wajib berformat "//iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}".`
    );
  }

  const normalizedWif = wifAudience.trim();
  const normalizedProjectId = params.projectId?.trim();
  const normalizedSa = params.serviceAccountEmail?.trim();
  const targetsProdDestination = Boolean(
    params.allowProductionTarget ||
    isProductionWifProviderResourceName(normalizedWif) ||
    normalizedProjectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    isProductionServiceAccountEmail(normalizedSa)
  );

  if (targetsProdDestination && params.allowProductionTarget !== true) {
    throw new Error(
      `[Keyless WIF Signer] FATAL: Pertukaran Google STS untuk identitas Production ("${PRODUCTION_WIF_CONSTANTS.projectId}") dikunci oleh PRODUCTION LOCK. Direct invocation tanpa allowProductionTarget: true ditolak.`
    );
  }

  if (targetsProdDestination && params.allowProductionTarget === true) {
    if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
      const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
      if (vercelEnv !== 'production') {
        throw new Error(
          `[Keyless WIF Signer] FATAL: Pertukaran STS Production pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
        );
      }
    }
    if (normalizedWif !== PRODUCTION_WIF_CONSTANTS.wifProviderResourceName) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: WIF Provider Production "${normalizedWif}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.wifProviderResourceName}".`
      );
    }
    if (normalizedProjectId && normalizedProjectId !== PRODUCTION_WIF_CONSTANTS.projectId) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Project ID Production "${normalizedProjectId}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.projectId}".`
      );
    }
    if (normalizedSa && normalizedSa !== PRODUCTION_WIF_CONSTANTS.serviceAccountEmail) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Service Account Production "${normalizedSa}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.serviceAccountEmail}".`
      );
    }
  }

  const effectivePolicy = resolveEffectiveOidcValidationPolicy({
    policy: oidcValidationPolicy,
    oidcIssuer:
      params.oidcIssuer !== undefined
        ? params.oidcIssuer
        : oidcValidationPolicy?.expectedIssuer !== undefined
          ? oidcValidationPolicy.expectedIssuer
          : targetsProdDestination
            ? process.env.VERCEL_OIDC_ISSUER
            : undefined,
    oidcAudience:
      params.oidcAudience !== undefined
        ? params.oidcAudience
        : oidcValidationPolicy?.expectedAudience !== undefined
          ? oidcValidationPolicy.expectedAudience
          : targetsProdDestination
            ? process.env.VERCEL_OIDC_AUDIENCE
            : undefined,
    expectedSubject:
      params.expectedSubject !== undefined
        ? params.expectedSubject
        : oidcValidationPolicy?.expectedSubject !== undefined
          ? oidcValidationPolicy.expectedSubject
          : targetsProdDestination
            ? process.env.VERCEL_OIDC_EXPECTED_SUB
            : undefined,
    projectId: normalizedProjectId,
    serviceAccountEmail: normalizedSa,
    wifProviderResourceName: normalizedWif,
    allowProductionTarget: params.allowProductionTarget,
  });

  if (effectivePolicy) {
    validateVercelOidcToken(oidcToken, effectivePolicy);
  }

  const stsBody = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience: normalizedWif,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token: oidcToken.trim(),
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  });

  const res = await fetchFn('https://sts.googleapis.com/v1/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: stsBody.toString(),
  });

  const { parsed: data, rawText } = await parseJsonResponseSafely(res);
  if (!res.ok) {
    const detail = data?.error_description || data?.error || rawText || `HTTP ${res.status}`;
    throw new Error(
      redactWifSecrets(`Google STS Token Exchange gagal (${res.status}): ${detail}`, [oidcToken])
    );
  }

  if (!data?.access_token) {
    throw new Error('Google STS tidak mengembalikan access_token.');
  }

  const expiresInSec = typeof data?.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : undefined;
  return {
    accessToken: data.access_token,
    expiresAtMs: expiresInSec ? Date.now() + expiresInSec * 1000 : undefined,
  };
}

export async function exchangeOidcForGoogleStsToken(params: {
  oidcToken: string;
  wifAudience: string;
  oidcValidationPolicy?: VercelOidcValidationPolicy;
  allowProductionTarget?: boolean;
  projectId?: string;
  serviceAccountEmail?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  expectedSubject?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const result = await exchangeOidcForGoogleStsTokenDetailed(params);
  return result.accessToken;
}

/**
 * 3. Melakukan impersonasi Service Account target untuk mendapatkan Service Account Access Token.
 */
export async function impersonateServiceAccountDetailed(params: {
  stsAccessToken: string;
  serviceAccountEmail: string;
  allowProductionTarget?: boolean;
  projectId?: string;
  wifProviderResourceName?: string;
  fetchFn?: typeof fetch;
}): Promise<ExchangedAccessTokenResult> {
  const { stsAccessToken, serviceAccountEmail, fetchFn = fetch } = params;

  if (!stsAccessToken || !stsAccessToken.trim()) {
    throw new Error('Google STS Access Token kosong.');
  }
  if (!serviceAccountEmail || !serviceAccountEmail.includes('@')) {
    throw new Error(`Email Service Account tidak valid: "${serviceAccountEmail}".`);
  }
  const normalizedSa = serviceAccountEmail.trim();
  const normalizedProjectId = params.projectId?.trim();
  const normalizedWif = params.wifProviderResourceName?.trim();

  if (normalizedSa.includes('ais-sandbox') || normalizedSa.includes('@ais-')) {
    throw new Error(`Identitas sandbox AI Studio ("${normalizedSa}") ditolak untuk impersonasi WIF.`);
  }

  const targetsProdDestination = Boolean(
    params.allowProductionTarget ||
    isProductionServiceAccountEmail(normalizedSa) ||
    normalizedProjectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    isProductionWifProviderResourceName(normalizedWif)
  );
  if (targetsProdDestination && params.allowProductionTarget !== true) {
    throw new Error(
      `[Keyless WIF Signer] FATAL: Impersonasi Service Account Production ("${PRODUCTION_WIF_CONSTANTS.projectId}") dikunci oleh PRODUCTION LOCK. Direct invocation tanpa allowProductionTarget: true ditolak.`
    );
  }
  if (targetsProdDestination && params.allowProductionTarget === true) {
    if (normalizedSa !== PRODUCTION_WIF_CONSTANTS.serviceAccountEmail) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Service Account Production "${normalizedSa}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.serviceAccountEmail}".`
      );
    }
    if (normalizedProjectId && normalizedProjectId !== PRODUCTION_WIF_CONSTANTS.projectId) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Project ID Production "${normalizedProjectId}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.projectId}".`
      );
    }
    if (normalizedWif && normalizedWif !== PRODUCTION_WIF_CONSTANTS.wifProviderResourceName) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: WIF Provider Production "${normalizedWif}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.wifProviderResourceName}".`
      );
    }
  }

  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(normalizedSa)}:generateAccessToken`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${stsAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      scope: [
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/identitytoolkit',
      ],
    }),
  });

  const { parsed: data, rawText } = await parseJsonResponseSafely(res);
  if (!res.ok) {
    const detail = data?.error?.message || data?.error || rawText || `HTTP ${res.status}`;
    throw new Error(
      redactWifSecrets(`Service Account impersonation gagal (${res.status}): ${detail}`, [stsAccessToken])
    );
  }

  if (!data?.accessToken) {
    throw new Error('IAM Credentials tidak mengembalikan accessToken impersonasi.');
  }

  const parsedExpire =
    typeof data?.expireTime === 'string' && !Number.isNaN(Date.parse(data.expireTime))
      ? Date.parse(data.expireTime)
      : undefined;

  return {
    accessToken: data.accessToken,
    expiresAtMs: parsedExpire,
  };
}

export async function impersonateServiceAccount(params: {
  stsAccessToken: string;
  serviceAccountEmail: string;
  allowProductionTarget?: boolean;
  projectId?: string;
  wifProviderResourceName?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const result = await impersonateServiceAccountDetailed(params);
  return result.accessToken;
}

/**
 * 4. Menandatangani JWT Custom Token Firebase secara kriptografis menggunakan IAM Credentials API signBlob.
 */
export async function signCustomTokenWithIam(params: {
  saAccessToken: string;
  serviceAccountEmail: string;
  unsignedToken: string;
  allowProductionTarget?: boolean;
  projectId?: string;
  wifProviderResourceName?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const { saAccessToken, serviceAccountEmail, unsignedToken, fetchFn = fetch } = params;

  if (!saAccessToken || !saAccessToken.trim()) {
    throw new Error('Service Account Access Token kosong untuk IAM signBlob.');
  }
  if (!serviceAccountEmail || !serviceAccountEmail.includes('@')) {
    throw new Error(`Email Service Account tidak valid untuk IAM signBlob: "${serviceAccountEmail}".`);
  }
  const normalizedSa = serviceAccountEmail.trim();
  const normalizedProjectId = params.projectId?.trim();
  const normalizedWif = params.wifProviderResourceName?.trim();

  if (normalizedSa.includes('ais-sandbox') || normalizedSa.includes('@ais-')) {
    throw new Error(`Identitas sandbox AI Studio ("${normalizedSa}") ditolak untuk IAM signBlob.`);
  }

  const targetsProdDestination = Boolean(
    params.allowProductionTarget ||
    isProductionServiceAccountEmail(normalizedSa) ||
    normalizedProjectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    isProductionWifProviderResourceName(normalizedWif)
  );
  if (targetsProdDestination && params.allowProductionTarget !== true) {
    throw new Error(
      `[Keyless WIF Signer] FATAL: Penandatanganan IAM signBlob untuk Production ("${PRODUCTION_WIF_CONSTANTS.projectId}") dikunci oleh PRODUCTION LOCK. Direct invocation tanpa allowProductionTarget: true ditolak.`
    );
  }
  if (targetsProdDestination && params.allowProductionTarget === true) {
    if (normalizedSa !== PRODUCTION_WIF_CONSTANTS.serviceAccountEmail) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Service Account Production "${normalizedSa}" tidak cocok untuk IAM signBlob; wajib "${PRODUCTION_WIF_CONSTANTS.serviceAccountEmail}".`
      );
    }
    if (normalizedProjectId && normalizedProjectId !== PRODUCTION_WIF_CONSTANTS.projectId) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Project ID Production "${normalizedProjectId}" tidak cocok untuk IAM signBlob; wajib "${PRODUCTION_WIF_CONSTANTS.projectId}".`
      );
    }
    if (normalizedWif && normalizedWif !== PRODUCTION_WIF_CONSTANTS.wifProviderResourceName) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: WIF Provider Production "${normalizedWif}" tidak cocok untuk IAM signBlob; wajib "${PRODUCTION_WIF_CONSTANTS.wifProviderResourceName}".`
      );
    }
  }

  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(normalizedSa)}:signBlob`;
  const base64Payload = Buffer.from(unsignedToken, 'utf8').toString('base64');

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${saAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      payload: base64Payload,
    }),
  });

  const { parsed: data, rawText } = await parseJsonResponseSafely(res);
  if (!res.ok) {
    const detail = data?.error?.message || data?.error || rawText || `HTTP ${res.status}`;
    throw new Error(
      redactWifSecrets(`IAM signBlob gagal (${res.status}): ${detail}`, [saAccessToken])
    );
  }

  if (!data?.signedBlob) {
    throw new Error('IAM signBlob tidak mengembalikan signature signedBlob.');
  }

  // Ubah standard base64 signature menjadi base64url
  const signatureUrlSafe = data.signedBlob
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  return `${unsignedToken}.${signatureUrlSafe}`;
}

/**
 * 5. Pipeline lengkap penerbitan Custom Token Firebase secara keyless melalui Vercel OIDC + Google WIF.
 */
export async function generateFirebaseCustomTokenKeyless(params: {
  uid: string;
  claims: Record<string, any>;
  config?: WifSignerConfig;
  oidcToken?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const { uid, claims, config, fetchFn = fetch } = params;

  const wifProviderResourceName =
    config?.wifProviderResourceName ||
    config?.wifAudience ||
    process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;

  const serviceAccountEmail =
    config?.serviceAccountEmail ||
    process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL ||
    process.env.FIREBASE_SERVICE_ACCOUNT_ID ||
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;

  if (!wifProviderResourceName) {
    throw new Error('Konfigurasi WIF Provider Resource Name (GCP_WORKLOAD_IDENTITY_PROVIDER) belum disetel.');
  }
  if (!isValidWifProviderResourceName(wifProviderResourceName)) {
    throw new Error(
      `Konfigurasi WIF Provider Resource Name tidak valid ("${wifProviderResourceName}"). ` +
      `Jangan gunakan URL OIDC Audience (https://vercel.com/...), wajib //iam.googleapis.com/projects/{PROJECT_NUMBER}/locations/global/workloadIdentityPools/{POOL}/providers/{PROVIDER}`
    );
  }
  if (!serviceAccountEmail) {
    throw new Error('Konfigurasi Service Account Email (FIREBASE_SERVICE_ACCOUNT_EMAIL) belum disetel.');
  }

  const normalizedSa = serviceAccountEmail.trim();
  const normalizedWif = wifProviderResourceName.trim();
  const normalizedProjectId = config?.projectId?.trim();
  const targetsProdDestination = Boolean(
    config?.allowProductionTarget ||
    normalizedProjectId === PRODUCTION_WIF_CONSTANTS.projectId ||
    normalizedSa === PRODUCTION_WIF_CONSTANTS.serviceAccountEmail ||
    normalizedSa.includes(PRODUCTION_WIF_CONSTANTS.projectId) ||
    normalizedWif === PRODUCTION_WIF_CONSTANTS.wifProviderResourceName ||
    normalizedWif.includes(`/projects/${PRODUCTION_WIF_CONSTANTS.projectNumber}/`)
  );

  if (targetsProdDestination && config?.allowProductionTarget !== true) {
    throw new Error(
      `[Keyless WIF Signer] FATAL: Identitas Production ("${PRODUCTION_WIF_CONSTANTS.projectId}") dikunci oleh PRODUCTION LOCK. Direct invocation tanpa allowProductionTarget: true ditolak.`
    );
  }

  if (targetsProdDestination && config?.allowProductionTarget === true) {
    if (process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined) {
      const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
      if (vercelEnv !== 'production') {
        throw new Error(
          `[Keyless WIF Signer] FATAL: Penerbitan Custom Token Production pada Vercel hanya diizinkan saat VERCEL_ENV="production" (diterima: "${vercelEnv || '<kosong>'}").`
        );
      }
    }
    if (normalizedSa !== PRODUCTION_WIF_CONSTANTS.serviceAccountEmail) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Service Account Production "${normalizedSa}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.serviceAccountEmail}".`
      );
    }
    if (normalizedWif !== PRODUCTION_WIF_CONSTANTS.wifProviderResourceName) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: WIF Provider Production "${normalizedWif}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.wifProviderResourceName}".`
      );
    }
    if (normalizedProjectId && normalizedProjectId !== PRODUCTION_WIF_CONSTANTS.projectId) {
      throw new Error(
        `[Keyless WIF Signer] FATAL: Project ID Production "${normalizedProjectId}" tidak cocok; wajib "${PRODUCTION_WIF_CONSTANTS.projectId}".`
      );
    }
  }

  const effectivePolicy = resolveEffectiveOidcValidationPolicy({
    policy: config?.oidcValidationPolicy,
    oidcIssuer: config?.oidcIssuer !== undefined ? config.oidcIssuer : process.env.VERCEL_OIDC_ISSUER,
    oidcAudience: config?.oidcAudience !== undefined ? config.oidcAudience : process.env.VERCEL_OIDC_AUDIENCE,
    expectedSubject:
      config?.expectedSubject !== undefined
        ? config.expectedSubject
        : process.env.VERCEL_OIDC_EXPECTED_SUB,
    projectId: normalizedProjectId,
    serviceAccountEmail: normalizedSa,
    wifProviderResourceName: normalizedWif,
    allowProductionTarget: config?.allowProductionTarget,
  });

  // 1. Dapatkan Vercel OIDC token secara request-scoped
  let oidcToken = params.oidcToken;
  if (!oidcToken) {
    oidcToken =
      (await getRuntimeVercelOidcToken({
        oidcAudience: config?.oidcAudience ?? effectivePolicy?.expectedAudience,
        validationPolicy: effectivePolicy,
        sdkGetVercelOidcToken: config?.sdkGetVercelOidcToken,
        sdkExchangeVercelOidcToken: config?.sdkExchangeVercelOidcToken,
      })) || undefined;
  }
  if (!oidcToken) {
    throw new Error('OIDC Token Vercel tidak ditemukan pada runtime ini.');
  }

  // 2. Google STS Token Exchange (memvalidasi klaim OIDC & Production Lock terlebih dahulu)
  const stsToken = await exchangeOidcForGoogleStsToken({
    oidcToken,
    wifAudience: normalizedWif,
    oidcValidationPolicy: effectivePolicy,
    allowProductionTarget: config?.allowProductionTarget === true,
    projectId: normalizedProjectId,
    serviceAccountEmail: normalizedSa,
    oidcIssuer: effectivePolicy?.expectedIssuer,
    oidcAudience: effectivePolicy?.expectedAudience,
    expectedSubject: effectivePolicy?.expectedSubject,
    fetchFn,
  });

  // 3. Service Account Impersonation
  const saToken = await impersonateServiceAccount({
    stsAccessToken: stsToken,
    serviceAccountEmail: normalizedSa,
    allowProductionTarget: config?.allowProductionTarget === true,
    projectId: normalizedProjectId,
    wifProviderResourceName: normalizedWif,
    fetchFn,
  });

  // 4. Susun struktur JWT Firebase Custom Token standar
  const now = Math.floor(Date.now() / 1000);
  const jwtHeader = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const jwtPayload = {
    iss: normalizedSa,
    sub: normalizedSa,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600,
    uid,
    claims,
  };

  const headerEncoded = base64UrlEncode(JSON.stringify(jwtHeader));
  const payloadEncoded = base64UrlEncode(JSON.stringify(jwtPayload));
  const unsignedToken = `${headerEncoded}.${payloadEncoded}`;

  // 5. Tandatangani secara resmi via IAM signBlob
  const customToken = await signCustomTokenWithIam({
    saAccessToken: saToken,
    serviceAccountEmail: normalizedSa,
    unsignedToken,
    allowProductionTarget: config?.allowProductionTarget === true,
    projectId: normalizedProjectId,
    wifProviderResourceName: normalizedWif,
    fetchFn,
  });

  return customToken;
}
