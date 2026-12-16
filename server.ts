import express from 'express';
import http from 'http';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isProduction = process.env.NODE_ENV === 'production';

// Server secrets & environment configuration
const geminiKey = process.env.GEMINI_API_KEY;
const supabaseUrl = (
  process.env.VITE_SUPABASE_URL ||
  process.env.Supabase_project_url ||
  process.env.SUPABASE_URL ||
  ''
).trim();
const supabaseAnonKey = (
  process.env.VITE_SUPABASE_ANON_KEY ||
  process.env.Supabase_anon_key ||
  process.env.Supabase_publishable_key ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();
const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

// Google Maps keys: keep server key separate from any referrer-restricted browser key
const serverMapsApiKey = (
  process.env.GOOGLE_MAPS_API_KEY ||
  process.env.VITE_GOOGLE_MAPS_API_KEY ||
  ''
).trim();
const browserMapsApiKey = (process.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();

const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
const emailFromAddress = (process.env.EMAIL_FROM || 'AfriTrade Trust <verification@afritradeos.co.za>').trim();

const adminPasscodeEnv = (process.env.ADMIN_PASSCODE || '').trim();
const adminClaimSecretEnv = (process.env.ADMIN_CLAIM_SECRET || '').trim();
const rawSessionSecret = (process.env.SESSION_SECRET || '').trim();

// Fail closed in production when SESSION_SECRET or admin bootstrap secret is absent
if (isProduction) {
  if (!rawSessionSecret || rawSessionSecret.length < 32) {
    console.error(
      'FATAL: SESSION_SECRET (minimum 32 characters) must be configured in production. Refusing to start.'
    );
    process.exit(1);
  }
  if (!adminPasscodeEnv && !adminClaimSecretEnv) {
    console.error(
      'FATAL: ADMIN_PASSCODE or ADMIN_CLAIM_SECRET must be configured in production. Refusing to start.'
    );
    process.exit(1);
  }
} else {
  if (!rawSessionSecret) {
    console.warn(
      '[SECURITY WARNING] SESSION_SECRET is unset in development; using an ephemeral in-memory signing key. Configure SESSION_SECRET (>=32 chars) before deploying.'
    );
  }
  if (!adminPasscodeEnv && !adminClaimSecretEnv) {
    console.warn(
      '[SECURITY WARNING] ADMIN_PASSCODE and ADMIN_CLAIM_SECRET are unset in development. Configure ADMIN_PASSCODE before public deployment.'
    );
  }
}

const sessionSecret = rawSessionSecret || crypto.randomBytes(32).toString('hex');

const app = express();
app.set('trust proxy', 1);
const httpServer = http.createServer(app);
const adminBusinessJsonParser = express.json({ limit: '4mb' });
const defaultJsonParser = express.json({ limit: '1mb' });
app.use((req, res, next) => {
  if (req.path === '/api/admin/sync-businesses' || req.path.startsWith('/api/admin/businesses/')) {
    return adminBusinessJsonParser(req, res, next);
  }
  return defaultJsonParser(req, res, next);
});

// Build explicit CSP frame-ancestors and connect-src allowlists
const extraFrameAncestors = (process.env.ALLOWED_FRAME_ANCESTORS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

let supabaseOrigin: string | null = null;
let supabaseWsOrigin: string | null = null;
if (supabaseUrl) {
  try {
    const parsedUrl = new URL(supabaseUrl);
    supabaseOrigin = parsedUrl.origin;
    supabaseWsOrigin = parsedUrl.origin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
  } catch {
    // Ignore malformed URL here
  }
}

app.use(
  helmet({
    xFrameOptions: false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: isProduction ? { maxAge: 31536000, includeSubDomains: true } : false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://maps.googleapis.com',
          'https://maps.gstatic.com',
        ],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https:',
          ...(supabaseOrigin ? [supabaseOrigin] : []),
        ],
        connectSrc: [
          "'self'",
          'https://*.supabase.co',
          'wss://*.supabase.co',
          'https://maps.googleapis.com',
          'https://places.googleapis.com',
          'https://routes.googleapis.com',
          ...(supabaseOrigin ? [supabaseOrigin] : []),
          ...(supabaseWsOrigin ? [supabaseWsOrigin] : []),
        ],
        workerSrc: ["'self'", 'blob:'],
        frameSrc: ["'self'"],
        frameAncestors: [
          "'self'",
          'https://aistudio.google.com',
          'https://*.google.com',
          'https://*.googleusercontent.com',
          ...extraFrameAncestors,
        ],
        formAction: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
  })
);

// ==============================================================================
// IN-MEMORY GOVERNANCE, PIN HASHES, CLAIMS & LOCKOUT STORES
// ==============================================================================
let claimedAdminSalt: string | null = null;
let claimedAdminHash: Buffer | null = null;
let claimSecretConsumed = false;
let adminSessionEpoch = 1;
const revokedAdminTokenIds = new Set<string>();

interface LockoutEntry {
  failures: number;
  lockedUntil: number;
}
const adminAuthLockoutMap = new Map<string, LockoutEntry>();
const businessPinLockoutMap = new Map<string, LockoutEntry>();

interface PinHashRecord {
  salt: string;
  hashHex: string;
  updatedAt: string;
}
const merchantPinStore = new Map<string, PinHashRecord>();

interface ClaimRecord {
  id: string;
  businessId: string;
  businessName: string;
  claimantUserId: string | null;
  claimantName: string;
  claimantRole: string;
  officialEmail: string;
  proofType: string;
  otpSalt?: string;
  otpHashHex?: string;
  otpExpiresAt?: number;
  otpAttempts: number;
  otpVerified: boolean;
  status: 'pending_otp' | 'pending_review' | 'approved' | 'rejected';
  adminNotes?: string;
  createdAt: string;
  reviewedAt?: string;
}
const claimsStore = new Map<string, ClaimRecord>();

interface SessionTokenPayload {
  sub: string;
  role: 'super_admin' | 'merchant' | 'buyer';
  businessId?: string;
  epoch: number;
  jti: string;
  iat: number;
  exp: number;
}

function getClientIp(req: express.Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;
function isSafeImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const candidate: unknown = trimmed;
  if (isSafeHttpUrl(candidate)) return true;
  return trimmed.length <= 600_000 && SAFE_DATA_IMAGE_REGEX.test(trimmed);
}

function isValidEntityId(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length >= 1 && raw.length <= 120;
}

const VALID_VERIFICATION_TIERS = new Set(['tier_3_audited', 'tier_2_registered', 'tier_1_basic', 'unverified']);
const VALID_USER_ROLES = new Set(['super_admin', 'merchant', 'buyer']);
const VALID_USER_STATUSES = new Set(['active', 'suspended', 'pending_review']);
const VALID_RFQ_STATUSES = new Set(['open', 'under_review', 'closed']);
const VALID_REPORT_STATUSES = new Set(['investigating', 'resolved', 'dismissed']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function auditLog(event: string, req: express.Request, details: Record<string, unknown> = {}) {
  console.info(
    JSON.stringify({
      audit: event,
      ip: getClientIp(req),
      path: req.originalUrl,
      timestamp: new Date().toISOString(),
      ...details,
    })
  );
}

function isLockedOut(map: Map<string, LockoutEntry>, key: string): number {
  const entry = map.get(key);
  if (!entry) return 0;
  if (entry.lockedUntil > Date.now()) {
    return Math.ceil((entry.lockedUntil - Date.now()) / 1000);
  }
  if (entry.lockedUntil > 0 && entry.lockedUntil <= Date.now()) {
    map.delete(key);
  }
  return 0;
}

function recordAuthFailure(
  map: Map<string, LockoutEntry>,
  key: string,
  maxFailures = 5,
  lockoutMs = 15 * 60 * 1000
): { locked: boolean; retryAfterSec: number } {
  const current = map.get(key) || { failures: 0, lockedUntil: 0 };
  const nextFailures = current.failures + 1;
  const lockedUntil = nextFailures >= maxFailures ? Date.now() + lockoutMs : 0;
  map.set(key, { failures: nextFailures, lockedUntil });
  return {
    locked: lockedUntil > 0,
    retryAfterSec: lockedUntil > 0 ? Math.ceil(lockoutMs / 1000) : 0,
  };
}

function clearAuthFailures(map: Map<string, LockoutEntry>, key: string) {
  map.delete(key);
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function hashSecretScrypt(secret: string, saltHex: string): Buffer {
  return crypto.scryptSync(secret, saltHex, 64);
}

function verifySecretScrypt(candidate: string, saltHex: string, storedHash: Buffer): boolean {
  const candidateHash = hashSecretScrypt(candidate, saltHex);
  if (candidateHash.length !== storedHash.length) return false;
  return crypto.timingSafeEqual(candidateHash, storedHash);
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signSessionToken(
  subject: string,
  role: 'super_admin' | 'merchant' | 'buyer',
  ttlSeconds = 14400,
  businessId?: string
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: SessionTokenPayload = {
    sub: subject,
    role,
    ...(businessId ? { businessId } : {}),
    epoch: adminSessionEpoch,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + ttlSeconds,
  };
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const signature = base64UrlEncode(
    crypto.createHmac('sha256', sessionSecret).update(`${header}.${payload}`).digest()
  );
  return `${header}.${payload}.${signature}`;
}

function verifySessionToken(
  token: string,
  allowedRoles: Array<'super_admin' | 'merchant' | 'buyer'> = ['super_admin']
): SessionTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, sig] = parts;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', sessionSecret).update(`${header}.${payload}`).digest()
    );
    if (!timingSafeEqualStrings(sig, expectedSig)) return null;

    const decoded = JSON.parse(base64UrlDecode(payload)) as SessionTokenPayload;
    const now = Math.floor(Date.now() / 1000);
    if (
      !allowedRoles.includes(decoded.role) ||
      decoded.epoch !== adminSessionEpoch ||
      typeof decoded.exp !== 'number' ||
      decoded.exp <= now ||
      !decoded.jti ||
      revokedAdminTokenIds.has(decoded.jti)
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function requireAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = authHeader.slice(7).trim();
  const payload = verifySessionToken(token, ['super_admin']);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired admin session token' });
  }
  (req as any).adminUser = payload;
  next();
}

// Short cache for verified Supabase access tokens to avoid excessive auth roundtrips
const supabaseUserCache = new Map<string, { id: string; email?: string; expiresAt: number }>();

async function verifySupabaseBearerToken(token: string): Promise<{ id: string; email?: string } | null> {
  if (!token || !supabaseUrl || !supabaseAnonKey) return null;
  const cacheKey = crypto.createHash('sha256').update(token).digest('hex');
  const cached = supabaseUserCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { id: cached.id, email: cached.email };
  }
  try {
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseAnonKey,
      },
    });
    if (!userRes.ok) return null;
    const user = await userRes.json();
    if (!user?.id) return null;
    supabaseUserCache.set(cacheKey, {
      id: user.id,
      email: user.email,
      expiresAt: Date.now() + 30_000,
    });
    return { id: user.id, email: user.email };
  } catch {
    return null;
  }
}

async function resolveAuthenticatedCaller(
  req: express.Request
): Promise<{ kind: 'admin' | 'merchant' | 'buyer' | 'supabase'; id: string; email?: string; businessId?: string } | null> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const sessionPayload = verifySessionToken(token, ['super_admin', 'merchant', 'buyer']);
  if (sessionPayload) {
    return {
      kind: sessionPayload.role === 'super_admin' ? 'admin' : sessionPayload.role,
      id: sessionPayload.sub,
      businessId: sessionPayload.businessId,
    };
  }

  const sbUser = await verifySupabaseBearerToken(token);
  if (sbUser) {
    return { kind: 'supabase', id: sbUser.id, email: sbUser.email };
  }
  return null;
}

// Middleware requiring authenticated Supabase user or server-issued session when configured
async function requireAuthenticatedCaller(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const caller = await resolveAuthenticatedCaller(req);
  if (!caller) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in to use this feature.',
    });
  }
  (req as any).caller = caller;
  next();
}

// Helper for server-side Supabase REST / RPC calls using service_role key
async function supabaseServiceFetch(
  restPath: string,
  options: {
    method?: string;
    body?: unknown;
    prefer?: string;
  } = {}
): Promise<{ ok: boolean; status: number; data: any; count?: number; error?: string }> {
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return {
      ok: false,
      status: 503,
      data: null,
      error: 'SUPABASE_SERVICE_ROLE_KEY is not configured on the server.',
    };
  }
  try {
    const headers: Record<string, string> = {
      apikey: supabaseServiceRoleKey,
      Authorization: `Bearer ${supabaseServiceRoleKey}`,
      'Content-Type': 'application/json',
    };
    if (options.prefer) {
      headers.Prefer = options.prefer;
    }
    const res = await fetch(`${supabaseUrl}/rest/v1/${restPath}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: parsed,
        error: parsed?.message || parsed?.error || `Database error (${res.status})`,
      };
    }
    let exactCount: number | undefined;
    const contentRange = res.headers.get('content-range');
    if (contentRange) {
      const slashIdx = contentRange.lastIndexOf('/');
      if (slashIdx >= 0) {
        const rawTotal = contentRange.slice(slashIdx + 1).trim();
        const num = Number(rawTotal);
        if (Number.isFinite(num) && num >= 0) {
          exactCount = num;
        }
      }
    }
    return { ok: true, status: res.status, data: parsed, count: exactCount };
  } catch (err: any) {
    return {
      ok: false,
      status: 500,
      data: null,
      error: err?.message || 'Service role database request failed',
    };
  }
}

// ==============================================================================
// RATE LIMITERS
// ==============================================================================
const adminAuthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many admin authentication attempts. Please retry after 60 seconds.' },
});

const pinVerifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many PIN verification attempts. Please retry after 60 seconds.' },
});

const claimLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many ownership claim requests. Please retry after 60 seconds.' },
});

const aiBurstLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Rate limit reached for AI & Maps queries. Please slow down.' },
});

const aiHourlyQuotaLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Hourly IP quota exceeded for AI & Maps services.' },
});

const activityLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many activity log requests.' },
});

const ai = geminiKey
  ? new GoogleGenAI({
      apiKey: geminiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

// ==============================================================================
// HEALTH CHECK (Minimal metadata only)
// ==============================================================================
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    version: '2.2.0-realtime',
  });
});

// ==============================================================================
// SUPER ADMIN AUTHENTICATION & GOVERNANCE ENDPOINTS
// ==============================================================================
app.get('/api/admin/status', (_req, res) => {
  if (adminPasscodeEnv) {
    return res.json({ configured: true, mode: 'env' });
  }
  if (claimedAdminHash) {
    return res.json({ configured: true, mode: 'claimed' });
  }
  if (adminClaimSecretEnv) {
    return res.json({ configured: false, mode: 'claim_secret_required' });
  }
  return res.json({
    configured: false,
    mode: isProduction ? 'disabled' : 'unclaimed',
  });
});

app.post('/api/admin/claim', adminAuthLimiter, (req, res) => {
  const ip = getClientIp(req);
  const lockedSec = isLockedOut(adminAuthLockoutMap, `claim:${ip}`);
  if (lockedSec > 0) {
    auditLog('admin_claim_blocked_lockout', req, { retryAfterSec: lockedSec });
    return res.status(429).json({
      error: `Too many failed claim attempts. Try again in ${lockedSec} seconds.`,
    });
  }

  if (adminPasscodeEnv || claimedAdminHash || claimSecretConsumed) {
    auditLog('admin_claim_rejected_already_configured', req);
    return res.status(409).json({ error: 'Admin passcode is already configured. Please sign in.' });
  }

  if (isProduction && !adminClaimSecretEnv) {
    auditLog('admin_claim_rejected_disabled_in_prod', req);
    return res.status(403).json({
      error: 'Admin claim is disabled in production without ADMIN_CLAIM_SECRET.',
    });
  }

  if (adminClaimSecretEnv) {
    const providedClaimSecret =
      typeof req.body?.claimSecret === 'string' ? req.body.claimSecret.trim() : '';
    if (!providedClaimSecret || !timingSafeEqualStrings(providedClaimSecret, adminClaimSecretEnv)) {
      const failRes = recordAuthFailure(adminAuthLockoutMap, `claim:${ip}`);
      auditLog('admin_claim_invalid_secret', req, { locked: failRes.locked });
      return res.status(403).json({ error: 'Invalid one-time ADMIN_CLAIM_SECRET.' });
    }
  }

  const rawPasskey = typeof req.body?.passkey === 'string' ? req.body.passkey.trim() : '';
  if (rawPasskey.length < 8 || rawPasskey.length > 128) {
    auditLog('admin_claim_invalid_passkey_length', req);
    return res.status(400).json({ error: 'Passcode must be between 8 and 128 characters.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  claimedAdminSalt = salt;
  claimedAdminHash = hashSecretScrypt(rawPasskey, salt);
  claimSecretConsumed = true;
  clearAuthFailures(adminAuthLockoutMap, `claim:${ip}`);

  const token = signSessionToken('admin-claimed', 'super_admin');
  auditLog('admin_claim_success', req, { mode: 'claimed' });
  return res.json({
    token,
    expiresIn: 14400,
    mode: 'claimed',
  });
});

app.post('/api/admin/login', adminAuthLimiter, async (req, res) => {
  const ip = getClientIp(req);
  const lockedSec = isLockedOut(adminAuthLockoutMap, `login:${ip}`);
  if (lockedSec > 0) {
    auditLog('admin_login_blocked_lockout', req, { retryAfterSec: lockedSec });
    return res.status(429).json({
      error: `Account verification temporarily locked due to repeated failures. Retry in ${lockedSec} seconds.`,
    });
  }

  try {
    const rawPasskey = typeof req.body?.passkey === 'string' ? req.body.passkey.trim() : '';
    const supabaseAccessToken =
      typeof req.body?.supabaseAccessToken === 'string' ? req.body.supabaseAccessToken.trim() : '';

    // Option 1: Verify active Supabase super_admin session
    if (supabaseAccessToken && supabaseUrl && supabaseAnonKey) {
      const sbUser = await verifySupabaseBearerToken(supabaseAccessToken);
      if (sbUser?.id) {
        const roleRes = await fetch(
          `${supabaseUrl}/rest/v1/platform_users?auth_user_id=eq.${encodeURIComponent(sbUser.id)}&select=role,status&limit=1`,
          {
            headers: {
              Authorization: `Bearer ${supabaseAccessToken}`,
              apikey: supabaseAnonKey,
            },
          }
        );
        if (roleRes.ok) {
          const rows = await roleRes.json();
          if (Array.isArray(rows) && rows[0]?.role === 'super_admin' && rows[0]?.status === 'active') {
            clearAuthFailures(adminAuthLockoutMap, `login:${ip}`);
            auditLog('admin_login_success_supabase', req, { userId: sbUser.id });
            const token = signSessionToken(`supabase:${sbUser.id}`, 'super_admin');
            return res.json({ token, expiresIn: 14400 });
          }
        }
      }
      if (!rawPasskey) {
        recordAuthFailure(adminAuthLockoutMap, `login:${ip}`);
        auditLog('admin_login_failed_supabase_role', req);
        return res.status(403).json({ error: 'Signed-in account does not hold active super_admin clearance.' });
      }
    }

    // Option 2: Verify server passcode (env ADMIN_PASSCODE overrides any claimed passcode)
    if (adminPasscodeEnv) {
      if (!rawPasskey || !timingSafeEqualStrings(rawPasskey, adminPasscodeEnv)) {
        const failRes = recordAuthFailure(adminAuthLockoutMap, `login:${ip}`);
        auditLog('admin_login_failed_passkey', req, { locked: failRes.locked });
        return res.status(401).json({ error: 'Invalid Admin Passkey. Access Denied.' });
      }
      clearAuthFailures(adminAuthLockoutMap, `login:${ip}`);
      auditLog('admin_login_success_env', req);
      const token = signSessionToken('admin-env', 'super_admin');
      return res.json({ token, expiresIn: 14400 });
    }

    if (claimedAdminHash && claimedAdminSalt) {
      if (!rawPasskey || !verifySecretScrypt(rawPasskey, claimedAdminSalt, claimedAdminHash)) {
        const failRes = recordAuthFailure(adminAuthLockoutMap, `login:${ip}`);
        auditLog('admin_login_failed_claimed', req, { locked: failRes.locked });
        return res.status(401).json({ error: 'Invalid Admin Passkey. Access Denied.' });
      }
      clearAuthFailures(adminAuthLockoutMap, `login:${ip}`);
      auditLog('admin_login_success_claimed', req);
      const token = signSessionToken('admin-claimed', 'super_admin');
      return res.json({ token, expiresIn: 14400 });
    }

    return res.status(409).json({
      error: 'Admin governance passcode has not been initialized yet.',
    });
  } catch (err) {
    console.error('Error in /api/admin/login:', err);
    return res.status(500).json({ error: 'Authentication verification failed' });
  }
});

app.get('/api/admin/verify', requireAdminAuth, (req, res) => {
  const adminUser = (req as any).adminUser as SessionTokenPayload;
  res.json({
    authenticated: true,
    sub: adminUser.sub,
    exp: adminUser.exp,
  });
});

app.post('/api/admin/logout', requireAdminAuth, (req, res) => {
  const adminUser = (req as any).adminUser as SessionTokenPayload;
  revokedAdminTokenIds.add(adminUser.jti);
  auditLog('admin_logout', req, { sub: adminUser.sub });
  res.json({ ok: true });
});

app.post('/api/admin/rotate-sessions', requireAdminAuth, (req, res) => {
  adminSessionEpoch += 1;
  revokedAdminTokenIds.clear();
  auditLog('admin_rotate_sessions', req);
  res.json({ ok: true, rotatedAt: new Date().toISOString() });
});

// ==============================================================================
// SERVER-SIDE MERCHANT PIN HASHING, VERIFICATION & BUYER SESSION ENDPOINTS
// ==============================================================================
app.post('/api/merchant/register-pin', claimLimiter, async (req, res) => {
  try {
    const businessId = typeof req.body?.businessId === 'string' ? req.body.businessId.trim() : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';

    if (!businessId || businessId.length > 120 || pin.length < 6 || pin.length > 64) {
      return res.status(400).json({ error: 'Valid businessId and PIN (6-64 chars) are required.' });
    }

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    let persistedToCloud = false;

    // When Supabase service_role is configured, always enforce authenticated ownership
    // against the persisted business row before storing a PIN hash or issuing a merchant token.
    if (supabaseUrl && supabaseServiceRoleKey) {
      const sbUser = bearer ? await verifySupabaseBearerToken(bearer) : null;
      if (!sbUser) {
        return res.status(401).json({
          error: 'Authenticated account session is required to register a Security PIN.',
        });
      }

      const bizCheck = await supabaseServiceFetch(
        `businesses?id=eq.${encodeURIComponent(businessId)}&select=id,owner_id&limit=1`
      );
      if (!bizCheck.ok) {
        return res.status(502).json({ error: 'Unable to verify business ownership with database.' });
      }
      const row = Array.isArray(bizCheck.data) ? bizCheck.data[0] : null;
      if (!row) {
        return res.status(404).json({
          error: 'Business listing not found. Save the listing before registering its Security PIN.',
        });
      }
      if (!row.owner_id || row.owner_id !== sbUser.id) {
        auditLog('merchant_pin_register_forbidden', req, { businessId, userId: sbUser.id });
        return res.status(403).json({ error: 'Only the business owner can set this Security PIN.' });
      }

      const existingSecret = await supabaseServiceFetch(
        `business_pin_secrets?business_id=eq.${encodeURIComponent(businessId)}&select=business_id&limit=1`
      );
      if (existingSecret.ok && Array.isArray(existingSecret.data) && existingSecret.data.length > 0) {
        return res.status(409).json({
          error: 'Security PIN already set. Request rotation via the Super Admin portal.',
        });
      }

      const rpcRes = await supabaseServiceFetch('rpc/set_business_security_pin', {
        method: 'POST',
        body: { p_business_id: businessId, p_pin: pin },
      });
      if (!rpcRes.ok) {
        return res.status(502).json({ error: 'Failed to persist hashed Security PIN in database.' });
      }
      persistedToCloud = true;
    } else if (supabaseUrl && supabaseAnonKey && isProduction) {
      return res.status(503).json({
        error: 'Server credential storage is not configured.',
      });
    } else {
      // Local/preview mode without Supabase service_role: one-time registration per businessId
      if (merchantPinStore.has(businessId)) {
        return res.status(409).json({
          error: 'Security PIN is already registered for this business.',
        });
      }
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hashHex = hashSecretScrypt(pin, salt).toString('hex');
    merchantPinStore.set(businessId, {
      salt,
      hashHex,
      updatedAt: new Date().toISOString(),
    });

    const token = signSessionToken(`merchant:${businessId}`, 'merchant', 14400, businessId);
    auditLog('merchant_pin_registered', req, { businessId, persistedToCloud });
    return res.json({ ok: true, persistedToCloud, token });
  } catch (err) {
    console.error('Error in /api/merchant/register-pin:', err);
    return res.status(500).json({ error: 'Failed to register Security PIN' });
  }
});

app.post('/api/merchant/verify-pin', pinVerifyLimiter, async (req, res) => {
  try {
    const businessId = typeof req.body?.businessId === 'string' ? req.body.businessId.trim() : '';
    const rawPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';

    if (!businessId || !rawPin) {
      return res.status(400).json({ error: 'Business ID and Security PIN are required.' });
    }

    const lockedSec = isLockedOut(businessPinLockoutMap, businessId);
    if (lockedSec > 0) {
      auditLog('merchant_pin_locked_out', req, { businessId, retryAfterSec: lockedSec });
      return res.status(429).json({
        error: `PIN verification locked due to too many failed attempts. Retry in ${lockedSec} seconds.`,
      });
    }

    // 1. Check Supabase service_role RPC if configured
    if (supabaseUrl && supabaseServiceRoleKey) {
      const rpcRes = await supabaseServiceFetch('rpc/verify_business_pin', {
        method: 'POST',
        body: { p_business_id: businessId, p_pin: rawPin },
      });
      if (!rpcRes.ok && typeof rpcRes.error === 'string' && rpcRes.error.toLowerCase().includes('locked')) {
        auditLog('merchant_pin_locked_supabase', req, { businessId });
        return res.status(429).json({
          valid: false,
          error: 'PIN verification temporarily locked due to repeated failed attempts. Retry in 15 minutes.',
        });
      }
      if (rpcRes.ok && typeof rpcRes.data === 'boolean') {
        if (rpcRes.data === true) {
          clearAuthFailures(businessPinLockoutMap, businessId);
          const token = signSessionToken(`merchant:${businessId}`, 'merchant', 14400, businessId);
          auditLog('merchant_pin_verified_supabase', req, { businessId });
          return res.json({ valid: true, token });
        }
        const failRes = recordAuthFailure(businessPinLockoutMap, businessId);
        auditLog('merchant_pin_rejected_supabase', req, { businessId, locked: failRes.locked });
        return res.status(401).json({ valid: false, error: 'Invalid Security PIN.' });
      }
      // Fail closed when Supabase credential store is configured rather than trusting in-memory fallback
      return res.status(503).json({ valid: false, error: 'PIN verification service temporarily unavailable.' });
    }

    // 2. Check server-side salted scrypt hash store (exact match, constant-time, no fallback)
    const record = merchantPinStore.get(businessId);
    if (!record) {
      const failRes = recordAuthFailure(businessPinLockoutMap, businessId);
      auditLog('merchant_pin_not_found', req, { businessId, locked: failRes.locked });
      return res.status(401).json({
        valid: false,
        error: 'Invalid Security PIN or PIN requires rotation via Super Admin.',
      });
    }

    const storedBuf = Buffer.from(record.hashHex, 'hex');
    const matches = verifySecretScrypt(rawPin, record.salt, storedBuf);
    if (!matches) {
      const failRes = recordAuthFailure(businessPinLockoutMap, businessId);
      auditLog('merchant_pin_mismatch', req, { businessId, locked: failRes.locked });
      return res.status(401).json({ valid: false, error: 'Invalid Security PIN.' });
    }

    clearAuthFailures(businessPinLockoutMap, businessId);
    const token = signSessionToken(`merchant:${businessId}`, 'merchant', 14400, businessId);
    auditLog('merchant_pin_verified', req, { businessId });
    return res.json({ valid: true, token });
  } catch (err) {
    console.error('Error in /api/merchant/verify-pin:', err);
    return res.status(500).json({ valid: false, error: 'PIN verification failed' });
  }
});

app.post('/api/auth/buyer-session', pinVerifyLimiter, (req, res) => {
  if (isProduction && supabaseUrl && supabaseAnonKey) {
    return res.status(403).json({
      error: 'Guest buyer sessions are disabled in production. Please sign in with a Cloud account.',
    });
  }
  const buyerName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!buyerName || buyerName.length < 2 || buyerName.length > 120) {
    return res.status(400).json({ error: 'Valid buyer organization name (2-120 chars) is required.' });
  }
  const token = signSessionToken(`buyer:${crypto.randomUUID()}`, 'buyer', 14400);
  return res.json({ token, expiresIn: 14400 });
});

// ==============================================================================
// SERVER-SIDE BUSINESS OWNERSHIP CLAIMS (REAL OTP + ADMIN REVIEW QUEUE)
// ==============================================================================
async function sendClaimOtpEmail(
  toEmail: string,
  businessName: string,
  claimId: string,
  otpCode: string
): Promise<boolean> {
  if (!resendApiKey) return false;
  const safeBusinessName = businessName.replace(/[\r\n]+/g, ' ').slice(0, 120);
  try {
    const emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: emailFromAddress,
        to: [toEmail],
        subject: `AfriTrade Trust Ownership Verification OTP for ${safeBusinessName}`,
        text: `Your AfriTrade Trust ownership verification OTP for ${safeBusinessName} (Claim Ref: ${claimId}) is: ${otpCode}\n\nThis code expires in 10 minutes. Never share it with anyone.`,
      }),
    });
    return emailRes.ok;
  } catch (err) {
    console.warn('Failed to send claim OTP email:', err);
    return false;
  }
}

app.post('/api/claims/initiate', claimLimiter, async (req, res) => {
  try {
    const businessId = typeof req.body?.businessId === 'string' ? req.body.businessId.trim() : '';
    const businessName = typeof req.body?.businessName === 'string' ? req.body.businessName.trim().replace(/[\r\n]+/g, ' ') : '';
    const claimantName = typeof req.body?.claimantName === 'string' ? req.body.claimantName.trim() : '';
    const claimantRole = typeof req.body?.claimantRole === 'string' ? req.body.claimantRole.trim() : '';
    const officialEmail = typeof req.body?.officialEmail === 'string' ? req.body.officialEmail.trim().toLowerCase() : '';
    const proofType = typeof req.body?.proofType === 'string' ? req.body.proofType.trim() : '';

    if (
      !businessId || businessId.length > 120 ||
      !businessName || businessName.length > 200 ||
      !claimantName || claimantName.length > 120 ||
      claimantRole.length > 120 ||
      proofType.length > 80 ||
      !EMAIL_REGEX.test(officialEmail) || officialEmail.length > 254
    ) {
      return res.status(400).json({ error: 'Valid business, claimant name, and corporate email are required.' });
    }

    const caller = await resolveAuthenticatedCaller(req);
    const claimantUserId = caller?.kind === 'supabase' ? caller.id : null;
    const claimId = `clm-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    let otpDispatched = false;
    let otpSalt: string | undefined;
    let otpHashHex: string | undefined;
    let otpExpiresAt: number | undefined;
    let status: ClaimRecord['status'] = 'pending_review';

    if (resendApiKey) {
      const otpCode = crypto.randomInt(100000, 999999).toString();
      const sent = await sendClaimOtpEmail(officialEmail, businessName, claimId, otpCode);
      if (sent) {
        otpSalt = crypto.randomBytes(16).toString('hex');
        otpHashHex = hashSecretScrypt(otpCode, otpSalt).toString('hex');
        otpExpiresAt = Date.now() + 10 * 60 * 1000;
        otpDispatched = true;
        status = 'pending_otp';
      }
    }

    const record: ClaimRecord = {
      id: claimId,
      businessId,
      businessName,
      claimantUserId,
      claimantName,
      claimantRole: claimantRole || 'Authorized Representative',
      officialEmail,
      proofType: proofType || 'certificate_of_incorporation',
      otpSalt,
      otpHashHex,
      otpExpiresAt,
      otpAttempts: 0,
      otpVerified: false,
      status,
      createdAt: new Date().toISOString(),
    };

    claimsStore.set(claimId, record);

    let persistedToDatabase = false;
    if (supabaseUrl && supabaseServiceRoleKey) {
      const dbRes = await supabaseServiceFetch('business_claims', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          id: record.id,
          business_id: record.businessId,
          business_name: record.businessName,
          claimant_user_id: record.claimantUserId,
          claimant_name: record.claimantName,
          claimant_role: record.claimantRole,
          official_email: record.officialEmail,
          proof_type: record.proofType,
          otp_hash: otpSalt && otpHashHex ? `${otpSalt}:${otpHashHex}` : null,
          otp_expires_at: otpExpiresAt ? new Date(otpExpiresAt).toISOString() : null,
          otp_attempts: 0,
          otp_verified: false,
          status: record.status,
        },
      });
      persistedToDatabase = dbRes.ok;
    }

    auditLog('business_claim_initiated', req, {
      claimId,
      businessId,
      otpDispatched,
      persistedToDatabase,
    });

    return res.status(201).json({
      claimId,
      status: record.status,
      otpDispatched,
      persistedToDatabase,
      message: otpDispatched
        ? `A 6-digit verification OTP has been dispatched to ${officialEmail}. Enter the code below to advance your claim to Admin Review.`
        : `Claim ${claimId} has been saved to the AfriTrade Trust Admin Verification Queue. Automated email OTP dispatch is not active on this server, so an administrator will verify your corporate documents directly.`,
    });
  } catch (err) {
    console.error('Error in /api/claims/initiate:', err);
    return res.status(500).json({ error: 'Failed to initiate ownership claim.' });
  }
});

app.post('/api/claims/verify-otp', claimLimiter, async (req, res) => {
  try {
    const claimId = typeof req.body?.claimId === 'string' ? req.body.claimId.trim() : '';
    const otp = typeof req.body?.otp === 'string' ? req.body.otp.trim() : '';

    if (!claimId || !otp) {
      return res.status(400).json({ error: 'Claim reference and OTP code are required.' });
    }

    let record = claimsStore.get(claimId);
    if (!record && supabaseUrl && supabaseServiceRoleKey) {
      const dbRes = await supabaseServiceFetch(
        `business_claims?id=eq.${encodeURIComponent(claimId)}&limit=1`
      );
      const row = Array.isArray(dbRes.data) ? dbRes.data[0] : null;
      if (row) {
        const [s, h] = typeof row.otp_hash === 'string' ? row.otp_hash.split(':') : [];
        record = {
          id: row.id,
          businessId: row.business_id,
          businessName: row.business_name,
          claimantUserId: row.claimant_user_id,
          claimantName: row.claimant_name,
          claimantRole: row.claimant_role,
          officialEmail: row.official_email,
          proofType: row.proof_type,
          otpSalt: s,
          otpHashHex: h,
          otpExpiresAt: row.otp_expires_at ? new Date(row.otp_expires_at).getTime() : undefined,
          otpAttempts: row.otp_attempts || 0,
          otpVerified: Boolean(row.otp_verified),
          status: row.status,
          createdAt: row.created_at,
        };
      }
    }

    if (!record || !record.otpSalt || !record.otpHashHex) {
      return res.status(404).json({ error: 'OTP challenge not found for this claim.' });
    }
    if (record.otpVerified) {
      return res.json({ verified: true, status: record.status });
    }
    if (record.otpAttempts >= 5) {
      return res.status(429).json({ error: 'Maximum OTP verification attempts exceeded.' });
    }
    if (!record.otpExpiresAt || record.otpExpiresAt < Date.now()) {
      return res.status(410).json({ error: 'OTP code has expired. Please submit a new claim.' });
    }

    const storedBuf = Buffer.from(record.otpHashHex, 'hex');
    const valid = verifySecretScrypt(otp, record.otpSalt, storedBuf);
    record.otpAttempts += 1;

    if (!valid) {
      claimsStore.set(claimId, record);
      if (supabaseUrl && supabaseServiceRoleKey) {
        await supabaseServiceFetch(`business_claims?id=eq.${encodeURIComponent(claimId)}`, {
          method: 'PATCH',
          body: { otp_attempts: record.otpAttempts },
        });
      }
      return res.status(401).json({ error: 'Invalid OTP code.' });
    }

    record.otpVerified = true;
    record.status = 'pending_review';
    claimsStore.set(claimId, record);

    if (supabaseUrl && supabaseServiceRoleKey) {
      await supabaseServiceFetch(`business_claims?id=eq.${encodeURIComponent(claimId)}`, {
        method: 'PATCH',
        body: { otp_verified: true, otp_attempts: record.otpAttempts, status: 'pending_review' },
      });
    }

    auditLog('business_claim_otp_verified', req, { claimId, businessId: record.businessId });
    return res.json({
      verified: true,
      status: 'pending_review',
      message: 'Corporate email OTP verified. Your claim is now in the Super Admin review queue.',
    });
  } catch (err) {
    console.error('Error in /api/claims/verify-otp:', err);
    return res.status(500).json({ error: 'OTP verification failed' });
  }
});

// ==============================================================================
// SUPER ADMIN SERVER-SIDE SNAPSHOT, DIAGNOSTICS & WRITES (SERVICE ROLE ONLY)
// ==============================================================================
const ADMIN_BUSINESS_COLUMNS = [
  'id',
  'owner_id',
  'name',
  'tagline',
  'tagline_pt',
  'tagline_fr',
  'tagline_sw',
  'tagline_ar',
  'country',
  'country_code',
  'city',
  'address',
  'latitude',
  'longitude',
  'primary_language',
  'supported_languages',
  'business_type',
  'industry',
  'phone',
  'whatsapp_number',
  'email',
  'website',
  'year_established',
  'employee_count',
  'verification_tier',
  'registered_entity_name',
  'registration_number',
  'registrar_authority',
  'registration_year',
  'phone_verified',
  'email_verified',
  'physical_site_audited',
  'audit_date',
  'auditor_name',
  'independent_certifications',
  'self_claimed_certifications',
  'verification_badge_url',
  'suspicious_reports_count',
  'afcfta_registered',
  'countries_served',
  'export_experience_years',
  'incoterms',
  'accepted_payment_methods',
  'trade_documents_ready',
  'main_corridors',
  'cover_image',
  'logo_image',
  'about',
  'about_pt',
  'about_fr',
  'about_sw',
  'about_ar',
  'rating',
  'review_count',
  'claimed_by_owner',
  'is_sme_storefront',
  'views_count',
  'whatsapp_clicks_count',
  'rfqs_received_count',
  'products',
  'verification_details',
  'trade_readiness',
  'created_at',
  'updated_at',
].join(',');

const ADMIN_USER_COLUMNS = [
  'id',
  'auth_user_id',
  'name',
  'email',
  'phone',
  'role',
  'status',
  'country',
  'country_code',
  'organization_name',
  'business_id',
  'verification_tier',
  'notes',
  'created_at',
  'updated_at',
  'last_login_at',
].join(',');

async function recordServerVerificationActivity(entry: {
  title: string;
  description: string;
  country: string;
  countryCode: string;
  verifiedBadge: string;
}): Promise<void> {
  if (!supabaseUrl || !supabaseServiceRoleKey) return;
  await supabaseServiceFetch('trade_activities', {
    method: 'POST',
    prefer: 'return=minimal',
    body: {
      id: `act-ver-${crypto.randomUUID()}`,
      type: 'verification',
      title: entry.title.slice(0, 140),
      description: entry.description.slice(0, 320),
      country: (entry.country || 'Pan-African').slice(0, 80),
      country_code: (entry.countryCode || 'AF').slice(0, 2).toUpperCase(),
      verified_badge: entry.verifiedBadge.slice(0, 60),
    },
  }).catch(() => {});
}

async function probeAnonPinColumnProtected(): Promise<boolean | null> {
  if (!supabaseUrl || !supabaseAnonKey) return null;
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/businesses?select=id,security_pin&limit=1`, {
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
      },
    });
    return !res.ok;
  } catch {
    return null;
  }
}

app.get('/api/admin/snapshot', requireAdminAuth, async (_req, res) => {
  const memoryClaims = Array.from(claimsStore.values()).map(({ otpSalt, otpHashHex, ...safe }) => safe);
  const configured = Boolean(supabaseUrl && supabaseAnonKey);
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    const pinColumnProtected = await probeAnonPinColumnProtected();
    return res.json({
      ok: true,
      configured,
      serviceRoleConfigured: false,
      persistedToCloud: false,
      pinColumnProtected,
      claims: memoryClaims,
      syncedAt: new Date().toISOString(),
    });
  }

  const [
    bizRes,
    reviewsRes,
    rfqRes,
    quotesRes,
    usersRes,
    reportsRes,
    claimsRes,
    activitiesRes,
    pinColumnProtected,
  ] = await Promise.all([
    supabaseServiceFetch(`businesses?select=${ADMIN_BUSINESS_COLUMNS}&order=created_at.desc`),
    supabaseServiceFetch(
      'business_reviews?select=id,business_id,author_name,author_company,author_role,rating,comment,verified_transaction,status,created_at&order=created_at.desc'
    ),
    supabaseServiceFetch('sourcing_requests?select=*&order=created_at.desc'),
    supabaseServiceFetch('quotations?select=*&order=created_at.desc'),
    supabaseServiceFetch(`platform_users?select=${ADMIN_USER_COLUMNS}&order=created_at.desc`),
    supabaseServiceFetch('suspicious_reports?select=*&order=created_at.desc'),
    supabaseServiceFetch(
      'business_claims?select=id,business_id,business_name,claimant_user_id,claimant_name,claimant_role,official_email,proof_type,otp_verified,status,admin_notes,reviewed_at,created_at&order=created_at.desc'
    ),
    supabaseServiceFetch('trade_activities?select=*&order=created_at.desc&limit=50'),
    probeAnonPinColumnProtected(),
  ]);

  const errors: Record<string, string> = {};
  if (!bizRes.ok) errors.businesses = bizRes.error || 'Failed to read businesses';
  if (!reviewsRes.ok) errors.business_reviews = reviewsRes.error || 'Failed to read reviews';
  if (!rfqRes.ok) errors.sourcing_requests = rfqRes.error || 'Failed to read sourcing requests';
  if (!quotesRes.ok) errors.quotations = quotesRes.error || 'Failed to read quotations';
  if (!usersRes.ok) errors.platform_users = usersRes.error || 'Failed to read platform users';
  if (!reportsRes.ok) errors.suspicious_reports = reportsRes.error || 'Failed to read suspicious reports';
  if (!claimsRes.ok) errors.business_claims = claimsRes.error || 'Failed to read business claims';
  if (!activitiesRes.ok) errors.trade_activities = activitiesRes.error || 'Failed to read trade activities';

  let mergedClaims = memoryClaims;
  if (claimsRes.ok && Array.isArray(claimsRes.data)) {
    const byId = new Map<string, any>();
    memoryClaims.forEach((c) => byId.set(c.id, c));
    claimsRes.data.forEach((r: any) => {
      byId.set(r.id, {
        id: r.id,
        businessId: r.business_id,
        businessName: r.business_name,
        claimantUserId: r.claimant_user_id,
        claimantName: r.claimant_name,
        claimantRole: r.claimant_role,
        officialEmail: r.official_email,
        proofType: r.proof_type,
        otpVerified: Boolean(r.otp_verified),
        status: r.status,
        adminNotes: r.admin_notes,
        reviewedAt: r.reviewed_at,
        createdAt: r.created_at,
      });
    });
    mergedClaims = Array.from(byId.values());
  }

  return res.json({
    ok: true,
    configured,
    serviceRoleConfigured: true,
    persistedToCloud: Object.keys(errors).length === 0,
    pinColumnProtected,
    hardenedSchemaApplied: Boolean(pinColumnProtected === true && claimsRes.ok),
    businesses: bizRes.ok && Array.isArray(bizRes.data) ? bizRes.data : null,
    reviews: reviewsRes.ok && Array.isArray(reviewsRes.data) ? reviewsRes.data : null,
    sourcingRequests: rfqRes.ok && Array.isArray(rfqRes.data) ? rfqRes.data : null,
    quotations: quotesRes.ok && Array.isArray(quotesRes.data) ? quotesRes.data : null,
    users: usersRes.ok && Array.isArray(usersRes.data) ? usersRes.data : null,
    reports: reportsRes.ok && Array.isArray(reportsRes.data) ? reportsRes.data : null,
    claims: mergedClaims,
    activities: activitiesRes.ok && Array.isArray(activitiesRes.data) ? activitiesRes.data : null,
    errors,
    syncedAt: new Date().toISOString(),
  });
});

app.get('/api/admin/diagnostics', requireAdminAuth, async (_req, res) => {
  const configured = Boolean(supabaseUrl && supabaseAnonKey);
  const serviceRoleConfigured = Boolean(supabaseUrl && supabaseServiceRoleKey);
  const pinColumnProtected = await probeAnonPinColumnProtected();
  const tables: Record<string, { status: 'OK' | 'ERROR'; message?: string; count?: number }> = {};

  if (serviceRoleConfigured) {
    const specs: Array<{ name: string; pk: string }> = [
      { name: 'businesses', pk: 'id' },
      { name: 'products', pk: 'id' },
      { name: 'sourcing_requests', pk: 'id' },
      { name: 'quotations', pk: 'id' },
      { name: 'business_reviews', pk: 'id' },
      { name: 'suspicious_reports', pk: 'id' },
      { name: 'platform_users', pk: 'id' },
      { name: 'trade_activities', pk: 'id' },
      { name: 'business_pin_secrets', pk: 'business_id' },
      { name: 'business_claims', pk: 'id' },
    ];
    const results = await Promise.all(
      specs.map(async (spec) => {
        const r = await supabaseServiceFetch(`${spec.name}?select=${spec.pk}&limit=1`, {
          prefer: 'count=exact',
        });
        return { name: spec.name, r };
      })
    );
    for (const { name, r } of results) {
      if (r.ok) {
        tables[name] = {
          status: 'OK',
          count: typeof r.count === 'number' ? r.count : Array.isArray(r.data) ? r.data.length : 0,
        };
      } else {
        tables[name] = {
          status: 'ERROR',
          message: r.error || `HTTP ${r.status}`,
        };
      }
    }
  }

  return res.json({
    timestamp: new Date().toISOString(),
    configured,
    serviceRoleConfigured,
    sessionSecretConfigured: rawSessionSecret.length >= 32,
    resendConfigured: Boolean(resendApiKey),
    pinColumnProtected,
    hardenedSchemaApplied: Boolean(
      pinColumnProtected === true &&
        tables.business_pin_secrets?.status === 'OK' &&
        tables.business_claims?.status === 'OK'
    ),
    tables,
  });
});
app.get('/api/admin/claims', requireAdminAuth, async (_req, res) => {
  const memoryList = Array.from(claimsStore.values()).map(({ otpSalt, otpHashHex, ...safe }) => safe);
  if (supabaseUrl && supabaseServiceRoleKey) {
    const dbRes = await supabaseServiceFetch(
      'business_claims?select=id,business_id,business_name,claimant_user_id,claimant_name,claimant_role,official_email,proof_type,otp_verified,status,admin_notes,reviewed_at,created_at&order=created_at.desc'
    );
    if (dbRes.ok && Array.isArray(dbRes.data)) {
      const dbMapped = dbRes.data.map((r: any) => ({
        id: r.id,
        businessId: r.business_id,
        businessName: r.business_name,
        claimantUserId: r.claimant_user_id,
        claimantName: r.claimant_name,
        claimantRole: r.claimant_role,
        officialEmail: r.official_email,
        proofType: r.proof_type,
        otpVerified: Boolean(r.otp_verified),
        status: r.status,
        adminNotes: r.admin_notes,
        reviewedAt: r.reviewed_at,
        createdAt: r.created_at,
      }));
      const byId = new Map<string, any>();
      memoryList.forEach((c) => byId.set(c.id, c));
      dbMapped.forEach((c: any) => byId.set(c.id, c));
      return res.json({ claims: Array.from(byId.values()) });
    }
  }
  return res.json({ claims: memoryList });
});

app.post('/api/admin/claims/:id/approve', requireAdminAuth, async (req, res) => {
  const claimId = req.params.id;
  if (!isValidEntityId(claimId)) {
    return res.status(400).json({ error: 'Invalid claim ID.' });
  }
  const adminNotes = typeof req.body?.adminNotes === 'string' ? req.body.adminNotes.trim() : 'Approved by Super Admin';
  const reviewedAt = new Date().toISOString();

  let claim = claimsStore.get(claimId);
  if (!claim && supabaseUrl && supabaseServiceRoleKey) {
    const dbRes = await supabaseServiceFetch(`business_claims?id=eq.${encodeURIComponent(claimId)}&limit=1`);
    const row = Array.isArray(dbRes.data) ? dbRes.data[0] : null;
    if (row) {
      claim = {
        id: row.id,
        businessId: row.business_id,
        businessName: row.business_name,
        claimantUserId: row.claimant_user_id,
        claimantName: row.claimant_name,
        claimantRole: row.claimant_role,
        officialEmail: row.official_email,
        proofType: row.proof_type,
        otpAttempts: row.otp_attempts || 0,
        otpVerified: Boolean(row.otp_verified),
        status: row.status,
        createdAt: row.created_at,
      };
    }
  }

  if (!claim) {
    return res.status(404).json({ error: 'Claim record not found.' });
  }

  claim.status = 'approved';
  claim.adminNotes = adminNotes;
  claim.reviewedAt = reviewedAt;
  claimsStore.set(claimId, claim);

  let persistedToCloud = false;
  if (supabaseUrl && supabaseServiceRoleKey) {
    const claimUpdate = await supabaseServiceFetch(`business_claims?id=eq.${encodeURIComponent(claimId)}`, {
      method: 'PATCH',
      body: { status: 'approved', admin_notes: adminNotes, reviewed_at: reviewedAt },
    });
    const bizPatch: Record<string, unknown> = { claimed_by_owner: true };
    if (claim.claimantUserId) {
      bizPatch.owner_id = claim.claimantUserId;
    }
    const bizUpdate = await supabaseServiceFetch(`businesses?id=eq.${encodeURIComponent(claim.businessId)}`, {
      method: 'PATCH',
      body: bizPatch,
    });
    persistedToCloud = claimUpdate.ok && bizUpdate.ok;
    if (persistedToCloud) {
      const bizMeta = await supabaseServiceFetch(
        `businesses?id=eq.${encodeURIComponent(claim.businessId)}&select=country,country_code&limit=1`
      );
      const metaRow = Array.isArray(bizMeta.data) ? bizMeta.data[0] : null;
      await recordServerVerificationActivity({
        title: `Ownership Verified: ${claim.businessName}`,
        description: `Corporate ownership claim approved for ${claim.businessName} after registry review.`,
        country: metaRow?.country || 'Pan-African',
        countryCode: metaRow?.country_code || 'AF',
        verifiedBadge: 'Owner Verified',
      });
    }
  }

  auditLog('admin_claim_approved', req, { claimId, businessId: claim.businessId, persistedToCloud });
  return res.json({ ok: true, businessId: claim.businessId, persistedToCloud });
});

app.post('/api/admin/claims/:id/reject', requireAdminAuth, async (req, res) => {
  const claimId = req.params.id;
  if (!isValidEntityId(claimId)) {
    return res.status(400).json({ error: 'Invalid claim ID.' });
  }
  const adminNotes = typeof req.body?.adminNotes === 'string' ? req.body.adminNotes.trim() : 'Rejected by Super Admin';
  const reviewedAt = new Date().toISOString();

  const existing = claimsStore.get(claimId);
  if (existing) {
    existing.status = 'rejected';
    existing.adminNotes = adminNotes;
    existing.reviewedAt = reviewedAt;
    claimsStore.set(claimId, existing);
  }

  let persistedToCloud = false;
  if (supabaseUrl && supabaseServiceRoleKey) {
    const claimUpdate = await supabaseServiceFetch(`business_claims?id=eq.${encodeURIComponent(claimId)}`, {
      method: 'PATCH',
      body: { status: 'rejected', admin_notes: adminNotes, reviewed_at: reviewedAt },
    });
    persistedToCloud = claimUpdate.ok;
  }

  auditLog('admin_claim_rejected', req, { claimId, persistedToCloud });
  return res.json({ ok: true, persistedToCloud });
});

app.post('/api/admin/businesses/:id/rotate-pin', requireAdminAuth, async (req, res) => {
  const businessId = req.params.id;
  if (!isValidEntityId(businessId)) {
    return res.status(400).json({ error: 'Invalid business ID.' });
  }
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(crypto.randomInt(0, chars.length));
  }
  const freshPin = `AFR-${code}`;
  const salt = crypto.randomBytes(16).toString('hex');
  const hashHex = hashSecretScrypt(freshPin, salt).toString('hex');
  merchantPinStore.set(businessId, { salt, hashHex, updatedAt: new Date().toISOString() });
  clearAuthFailures(businessPinLockoutMap, businessId);

  let persistedToCloud = false;
  if (supabaseUrl && supabaseServiceRoleKey) {
    const rpcRes = await supabaseServiceFetch('rpc/set_business_security_pin', {
      method: 'POST',
      body: { p_business_id: businessId, p_pin: freshPin },
    });
    persistedToCloud = rpcRes.ok;
    if (!rpcRes.ok) {
      auditLog('admin_rotate_business_pin_failed', req, { businessId });
      return res.status(502).json({
        ok: false,
        persistedToCloud: false,
        error: rpcRes.error || 'Failed to persist rotated PIN in database.',
      });
    }
  }

  auditLog('admin_rotate_business_pin', req, { businessId, persistedToCloud });
  return res.json({ ok: true, oneTimePin: freshPin, persistedToCloud });
});

function buildAdminBusinessDbPayload(b: any): Record<string, any> {
  return {
    id: b.id,
    name: b.name,
    tagline: b.tagline,
    country: b.country,
    country_code: b.countryCode,
    city: b.city,
    address: b.address,
    latitude: b.gpsCoordinates?.lat ?? null,
    longitude: b.gpsCoordinates?.lng ?? null,
    primary_language: b.primaryLanguage || 'en',
    supported_languages: b.supportedLanguages || ['en'],
    business_type: b.businessType || 'manufacturer',
    industry: b.industry,
    phone: b.phone,
    whatsapp_number: b.whatsappNumber,
    email: b.email,
    website: isSafeHttpUrl(b.website) ? b.website : null,
    year_established: b.yearEstablished,
    employee_count: b.employeeCount,
    verification_tier: VALID_VERIFICATION_TIERS.has(b.verification?.tier) ? b.verification.tier : 'unverified',
    registered_entity_name: b.verification?.registeredEntityName || b.name,
    registration_number: b.verification?.registrationNumber || '',
    registrar_authority: b.verification?.registrarAuthority || '',
    registration_year: b.verification?.registrationYear || 2022,
    phone_verified: Boolean(b.verification?.phoneVerified),
    email_verified: Boolean(b.verification?.emailVerified),
    physical_site_audited: Boolean(b.verification?.physicalSiteAudited),
    audit_date: b.verification?.auditDate || '',
    auditor_name: b.verification?.auditorName || null,
    independent_certifications: b.verification?.independentCertifications || [],
    self_claimed_certifications: b.verification?.selfClaimedCertifications || [],
    verification_badge_url: isSafeHttpUrl(b.verification?.verificationBadgeUrl)
      ? b.verification.verificationBadgeUrl
      : null,
    suspicious_reports_count: b.verification?.suspiciousReportsCount || 0,
    afcfta_registered: b.tradeReadiness?.afcftaRegistered ?? true,
    countries_served: b.tradeReadiness?.countriesServed || [],
    export_experience_years: b.tradeReadiness?.exportExperienceYears || 0,
    incoterms: b.tradeReadiness?.incoterms || ['FOB'],
    accepted_payment_methods: b.tradeReadiness?.acceptedPaymentMethods || [],
    trade_documents_ready: b.tradeReadiness?.tradeDocumentsReady || [],
    main_corridors: b.tradeReadiness?.mainCorridors || [],
    cover_image: isSafeImageUrl(b.coverImage) ? b.coverImage : null,
    logo_image: isSafeImageUrl(b.logoImage) ? b.logoImage : null,
    about: b.about,
    claimed_by_owner: Boolean(b.claimedByOwner),
    is_sme_storefront: Boolean(b.isSMEStorefront),
    products: b.products || [],
    verification_details: b.verification || {},
    trade_readiness: b.tradeReadiness || {},
  };
}

app.post('/api/admin/sync-businesses', requireAdminAuth, async (req, res) => {
  const list = Array.isArray(req.body?.businesses) ? req.body.businesses.slice(0, 500) : [];
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({
      ok: false,
      persistedToCloud: false,
      error: 'SUPABASE_SERVICE_ROLE_KEY is not configured on the server; cloud sync could not execute.',
    });
  }

  let synced = 0;
  let lastError = '';
  for (const biz of list) {
    const dbRes = await supabaseServiceFetch('businesses?on_conflict=id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: buildAdminBusinessDbPayload(biz),
    });
    if (dbRes.ok) {
      synced += 1;
    } else {
      lastError = dbRes.error || 'Database upsert failed';
    }
  }

  if (synced === 0 && list.length > 0) {
    return res.status(502).json({
      ok: false,
      persistedToCloud: false,
      error: lastError || 'Failed to persist listings to Supabase.',
    });
  }

  auditLog('admin_sync_businesses', req, { count: synced });
  return res.json({ ok: true, persistedToCloud: true, syncedCount: synced });
});

app.put('/api/admin/businesses/:id', requireAdminAuth, async (req, res) => {
  const biz = req.body?.business;
  if (!isValidEntityId(req.params.id) || !biz || biz.id !== req.params.id) {
    return res.status(400).json({ error: 'Valid business payload matching route ID is required.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({
      ok: false,
      persistedToCloud: false,
      error: 'SUPABASE_SERVICE_ROLE_KEY is not configured on the server.',
    });
  }
  const prevRes = await supabaseServiceFetch(
    `businesses?id=eq.${encodeURIComponent(req.params.id)}&select=verification_tier&limit=1`
  );
  const prevTier = Array.isArray(prevRes.data) ? prevRes.data[0]?.verification_tier : null;
  const payload = buildAdminBusinessDbPayload(biz);
  const dbRes = await supabaseServiceFetch('businesses?on_conflict=id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: payload,
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  const nextTier = payload.verification_tier;
  if (nextTier !== prevTier && (nextTier === 'tier_2_registered' || nextTier === 'tier_3_audited')) {
    await recordServerVerificationActivity({
      title: `${payload.name} Verified`,
      description: `Verified by AfriTrade Trust governance authority as ${
        nextTier === 'tier_3_audited' ? 'Tier 3 Physically Audited' : 'Tier 2 Registry Verified'
      }.`,
      country: payload.country || 'Pan-African',
      countryCode: payload.country_code || 'AF',
      verifiedBadge: nextTier === 'tier_3_audited' ? 'Tier 3 Audited' : 'Registry Verified',
    });
  }
  auditLog('admin_update_business', req, { businessId: biz.id, tier: nextTier });
  return res.json({ ok: true, persistedToCloud: true });
});

app.delete('/api/admin/businesses/:id', requireAdminAuth, async (req, res) => {
  if (!isValidEntityId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid business ID.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`businesses?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  auditLog('admin_delete_business', req, { businessId: req.params.id });
  return res.json({ ok: true, persistedToCloud: true });
});

app.post('/api/admin/users', requireAdminAuth, async (req, res) => {
  const u = req.body?.user;
  if (!u || !u.id || !u.email || !VALID_USER_ROLES.has(u.role) || !VALID_USER_STATUSES.has(u.status)) {
    return res.status(400).json({ error: 'Valid user payload with allowed role and status is required.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch('platform_users?on_conflict=id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: {
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone || '',
      role: u.role,
      status: u.status,
      country: u.country,
      country_code: u.countryCode || null,
      organization_name: u.organizationName || u.name,
      business_id: u.businessId || null,
      verification_tier: VALID_VERIFICATION_TIERS.has(u.verificationTier) ? u.verificationTier : 'unverified',
      notes: u.notes || '',
      last_login_at: u.lastLoginAt || new Date().toISOString(),
    },
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  auditLog('admin_upsert_user', req, { userId: u.id, role: u.role, status: u.status });
  return res.json({ ok: true, persistedToCloud: true });
});

app.put('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  const u = req.body?.user;
  if (!isValidEntityId(req.params.id) || !u || u.id !== req.params.id || !VALID_USER_ROLES.has(u.role) || !VALID_USER_STATUSES.has(u.status)) {
    return res.status(400).json({ error: 'Valid user payload matching route ID with allowed role and status is required.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`platform_users?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'PATCH',
    body: {
      name: u.name,
      phone: u.phone || '',
      role: u.role,
      status: u.status,
      country: u.country,
      country_code: u.countryCode || null,
      organization_name: u.organizationName || u.name,
      business_id: u.businessId || null,
      verification_tier: VALID_VERIFICATION_TIERS.has(u.verificationTier) ? u.verificationTier : 'unverified',
      notes: u.notes || '',
    },
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  auditLog('admin_update_user', req, { userId: u.id, role: u.role, status: u.status });
  return res.json({ ok: true, persistedToCloud: true });
});

app.delete('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  if (!isValidEntityId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid user ID.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`platform_users?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  auditLog('admin_delete_user', req, { userId: req.params.id });
  return res.json({ ok: true, persistedToCloud: true });
});

app.put('/api/admin/rfqs/:id', requireAdminAuth, async (req, res) => {
  const rfq = req.body?.rfq;
  if (!isValidEntityId(req.params.id) || !rfq || rfq.id !== req.params.id || !VALID_RFQ_STATUSES.has(rfq.status)) {
    return res.status(400).json({ error: 'Valid RFQ payload with allowed status is required.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`sourcing_requests?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'PATCH',
    body: { status: rfq.status },
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  return res.json({ ok: true, persistedToCloud: true });
});

app.delete('/api/admin/rfqs/:id', requireAdminAuth, async (req, res) => {
  if (!isValidEntityId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid RFQ ID.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`sourcing_requests?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  return res.json({ ok: true, persistedToCloud: true });
});

app.delete('/api/admin/quotations/:id', requireAdminAuth, async (req, res) => {
  if (!isValidEntityId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid quotation ID.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`quotations?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  return res.json({ ok: true, persistedToCloud: true });
});

app.put('/api/admin/reports/:id', requireAdminAuth, async (req, res) => {
  const report = req.body?.report;
  if (!isValidEntityId(req.params.id) || !report || report.id !== req.params.id || !VALID_REPORT_STATUSES.has(report.status)) {
    return res.status(400).json({ error: 'Valid report payload with allowed status is required.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`suspicious_reports?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'PATCH',
    body: { status: report.status },
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  return res.json({ ok: true, persistedToCloud: true });
});

app.delete('/api/admin/reports/:id', requireAdminAuth, async (req, res) => {
  if (!isValidEntityId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid report ID.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.status(503).json({ ok: false, persistedToCloud: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' });
  }
  const dbRes = await supabaseServiceFetch(`suspicious_reports?id=eq.${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
  });
  if (!dbRes.ok) {
    return res.status(dbRes.status).json({ ok: false, persistedToCloud: false, error: dbRes.error });
  }
  return res.json({ ok: true, persistedToCloud: true });
});

// Server-side Trade Activity Ticker Writer (writes via service_role; non-admins cannot forge verification badges)
app.post('/api/activities', activityLimiter, requireAuthenticatedCaller, async (req, res) => {
  const caller = (req as any).caller as { kind: 'admin' | 'merchant' | 'buyer' | 'supabase'; id: string };
  if (caller.kind === 'buyer') {
    return res.status(403).json({ error: 'A verified merchant, account, or admin session is required to publish trade activity.' });
  }
  const act = req.body?.activity;
  if (!act || !act.id || !act.title || !act.country || !act.countryCode) {
    return res.status(400).json({ error: 'Invalid trade activity payload.' });
  }
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return res.json({ ok: false, persistedToCloud: false });
  }
  const isAdminCaller = caller.kind === 'admin';
  const safeType =
    act.type === 'sourcing_posted'
      ? 'sourcing_posted'
      : act.type === 'verification' && isAdminCaller
      ? 'verification'
      : 'trade_match';
  const safeBadge =
    isAdminCaller && act.verifiedBadge ? String(act.verifiedBadge).slice(0, 60) : null;

  const dbRes = await supabaseServiceFetch('trade_activities?on_conflict=id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: {
      id: String(act.id).slice(0, 120),
      type: safeType,
      title: String(act.title).slice(0, 140),
      description: String(act.description || '').slice(0, 320),
      country: String(act.country).slice(0, 80),
      country_code: String(act.countryCode).slice(0, 2).toUpperCase(),
      value_usd: typeof act.valueUSD === 'number' && Number.isFinite(act.valueUSD) ? act.valueUSD : null,
      partner_country: act.partnerCountry ? String(act.partnerCountry).slice(0, 80) : null,
      verified_badge: safeBadge,
    },
  });
  return res.json({ ok: dbRes.ok, persistedToCloud: dbRes.ok });
});

// Cloud Real-time configuration endpoint (public anon key only)
app.get('/api/supabase/config', (_req, res) => {
  res.json({
    url: supabaseUrl,
    anonKey: supabaseAnonKey,
    configured: Boolean(supabaseUrl && supabaseAnonKey),
  });
});

// ==============================================================================
// RATE-LIMITED & AUTH-GUARDED MAPS / AI ROUTES
// ==============================================================================

// Server-side Geocoding Proxy (per-IP burst & hourly quota enforced)
app.post('/api/maps/geocode', aiBurstLimiter, aiHourlyQuotaLimiter, async (req, res) => {
  try {
    const { address } = req.body;
    if (!address || typeof address !== 'string' || address.length > 300) {
      return res.status(400).json({ error: 'Valid address is required' });
    }
    if (!serverMapsApiKey) {
      return res.status(503).json({ error: 'Google Maps API key not configured' });
    }

    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${encodeURIComponent(serverMapsApiKey)}`;
    const upstream = await fetch(url);
    const data = await upstream.json();

    if (upstream.status === 429 || data?.status === 'OVER_QUERY_LIMIT' || data?.error?.status === 'RESOURCE_EXHAUSTED') {
      return res.status(429).json({ error: 'quota_exceeded', code: 'RESOURCE_EXHAUSTED' });
    }

    if (data?.status === 'OK' && Array.isArray(data.results) && data.results.length > 0) {
      const top = data.results[0];
      return res.json({
        lat: top.geometry?.location?.lat,
        lng: top.geometry?.location?.lng,
        formattedAddress: top.formatted_address,
        placeId: top.place_id,
      });
    }

    return res.status(404).json({ error: data?.status || 'Address not found' });
  } catch (err: any) {
    console.error('Error in /api/maps/geocode:', err);
    return res.status(500).json({ error: 'Geocoding request failed' });
  }
});

// Server-side Routes API Proxy (computeRoutes v2; requires auth + per-IP quota)
app.post(
  '/api/maps/route-distance',
  aiBurstLimiter,
  aiHourlyQuotaLimiter,
  requireAuthenticatedCaller,
  async (req, res) => {
    try {
      const { origin, destination } = req.body;
      const oLat = Number(origin?.lat);
      const oLng = Number(origin?.lng);
      const dLat = Number(destination?.lat);
      const dLng = Number(destination?.lng);
      if (!Number.isFinite(oLat) || !Number.isFinite(oLng) || !Number.isFinite(dLat) || !Number.isFinite(dLng)) {
        return res.status(400).json({ error: 'Valid origin and destination coordinates are required' });
      }
      if (!serverMapsApiKey) {
        return res.status(503).json({ error: 'Google Maps API key not configured' });
      }

      const upstream = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': serverMapsApiKey,
          'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
        },
        body: JSON.stringify({
          origin: {
            location: { latLng: { latitude: oLat, longitude: oLng } },
          },
          destination: {
            location: { latLng: { latitude: dLat, longitude: dLng } },
          },
          travelMode: 'DRIVE',
          routingPreference: 'TRAFFIC_AWARE',
        }),
      });

      const data = await upstream.json();
      if (upstream.status === 429 || data?.error?.status === 'RESOURCE_EXHAUSTED') {
        return res.status(429).json({ error: 'quota_exceeded', code: 'RESOURCE_EXHAUSTED' });
      }

      const route = data?.routes?.[0];
      if (!route) {
        return res.status(404).json({ error: 'No driving route found between selected hubs' });
      }

      return res.json({
        distanceMeters: route.distanceMeters,
        duration: route.duration,
        encodedPolyline: route.polyline?.encodedPolyline || null,
      });
    } catch (err: any) {
      console.error('Error in /api/maps/route-distance:', err);
      return res.status(500).json({ error: 'Route calculation failed' });
    }
  }
);

// Smart Natural Language Business Search & Cross-Border Matcher (per-IP quota enforced)
app.post('/api/ai/natural-search', aiBurstLimiter, aiHourlyQuotaLimiter, async (req, res) => {
  try {
    const { query, language = 'en', businessSummaries = [] } = req.body;

    if (!query || typeof query !== 'string' || query.length > 500) {
      return res.status(400).json({ error: 'Valid query string is required' });
    }

    const boundedSummaries = Array.isArray(businessSummaries) ? businessSummaries.slice(0, 60) : [];

    if (!ai) {
      return res.json({
        fallback: true,
        parsedIntent: {
          keywords: query.toLowerCase().split(/\s+/),
          interpretation: `Searching African suppliers matching: "${query}"`,
        },
        afcftaAdvice:
          'Tip: Check supplier AfCFTA certificate of origin to qualify for preferential zero-tariff trading across AU member states.',
      });
    }

    const prompt = `You are AfriTrade Smart Match, a Pan-African B2B Trade & Supplier Matchmaking Engine.
The user wants to find African suppliers/businesses using this natural language query: "${query}"
The user's preferred interface language is: "${language}".

Below is the catalogue of candidate African businesses:
${JSON.stringify(boundedSummaries, null, 2)}

Your task:
1. Parse the user's intent: target product/industry, origin country or location, target export destination, verification requirements, and specific capabilities.
2. Rank the candidate businesses by relevance (0 to 100). Only include businesses that reasonably match the user's intent.
3. For each matched business, write a 1-2 sentence concise explanation highlighting verified facts.
4. Provide a practical AfCFTA or regional trade tip.
5. Translate the user query into key trade search terms in English, French, and Portuguese if relevant.

Return STRICT JSON matching this schema:
{
  "parsedIntent": {
    "productCategory": string,
    "originCountry": string,
    "destinationCountry": string,
    "mustBeVerified": boolean,
    "keyRequirements": string[]
  },
  "matches": [
    {
      "id": string,
      "score": number,
      "reason": string
    }
  ],
  "afcftaAdvice": string,
  "searchKeywords": string[]
}
Do not invent unverified certifications or capabilities. Only cite what is present in the candidate business data.`;

    try {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
        },
      });

      const text = response.text || '{}';
      const parsed = JSON.parse(text);
      return res.json(parsed);
    } catch (modelErr: any) {
      console.warn('Model call failed in /api/ai/natural-search, falling back to rule-based matcher:', modelErr?.message);
      const q = query.toLowerCase();
      const matchedBusinesses = boundedSummaries.filter((b: any) => {
        const text = `${b.name} ${b.country} ${b.industry} ${(b.products || []).join(' ')} ${(b.countriesServed || []).join(' ')}`.toLowerCase();
        return q.split(/\s+/).some((w: string) => w.length > 2 && text.includes(w));
      });

      return res.json({
        fallback: true,
        parsedIntent: {
          productCategory: q.includes('packag') || q.includes('embalagen') || q.includes('carton') ? 'Packaging & Containers' : 'Commercial Goods',
          originCountry: q.includes('angola') ? 'Angola' : q.includes('kenya') ? 'Kenya' : q.includes('nigeria') ? 'Nigeria' : 'Pan-African',
          destinationCountry: q.includes('namibia') ? 'Namibia' : 'Cross-Border',
          mustBeVerified: true,
          keyRequirements: ['Food-grade compliance', 'National registry verification'],
        },
        matches: matchedBusinesses.map((b: any) => ({
          id: b.id,
          score: 95,
          reason: `Verified in ${b.country}. Capable of cross-border supply.`,
        })),
        afcftaAdvice: 'AfCFTA corridor alert: Zero-tariff qualification applies when accompanied by Form B Certificate of Origin.',
        searchKeywords: [query, 'cross-border trade', 'verified supplier'],
      });
    }
  } catch (err: any) {
    console.error('Error in /api/ai/natural-search:', err);
    return res.status(500).json({ error: 'Search processing failed' });
  }
});

// WhatsApp Commercial Inquiry & RFQ Generator (requires authenticated caller + per-IP quota)
app.post(
  '/api/ai/draft-whatsapp',
  aiBurstLimiter,
  aiHourlyQuotaLimiter,
  requireAuthenticatedCaller,
  async (req, res) => {
    try {
      const {
        businessName,
        businessCountry,
        buyerName = 'Commercial Buyer',
        buyerCountry = 'Pan-African Buyer',
        inquiryType = 'quote',
        targetProduct = '',
        quantity = 'Wholesale volume',
        targetDestination = '',
        specificRequirements = '',
        preferredLanguage = 'en',
      } = req.body;

      if (!businessName) {
        return res.status(400).json({ error: 'Business name is required' });
      }

      if (!ai) {
        const fallbackText = `Hello ${businessName},\n\nI discovered your verified profile on AfriTrade Trust. We are interested in sourcing ${targetProduct || 'your products'} for delivery to ${targetDestination || buyerCountry}.\n\nCould you please share your wholesale price quotation for ${quantity}, along with your Minimum Order Quantity (MOQ) and lead time?\n\nLooking forward to doing business,\n${buyerName}`;
        return res.json({ draftMessage: fallbackText, language: preferredLanguage });
      }

      const prompt = `You are an expert Pan-African trade facilitator assisting a commercial buyer in contacting an African supplier on WhatsApp.
Context:
- Supplier: ${businessName} (Country: ${businessCountry})
- Buyer: ${buyerName} (From: ${buyerCountry})
- Inquiry Type: ${inquiryType}
- Target Product/Service: ${targetProduct}
- Order Quantity: ${quantity}
- Destination Port / City: ${targetDestination || buyerCountry}
- Special Requirements: ${specificRequirements || 'Standard wholesale terms'}
- Desired Message Language: ${preferredLanguage} (en=English, pt=Portuguese, fr=French, sw=Kiswahili, ar=Arabic)

Generate a ready-to-send WhatsApp commercial message under 140 words in JSON:
{
  "draftMessage": string,
  "greeting": string,
  "keyChecklist": string[]
}`;

      try {
        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
          },
        });

        const text = response.text || '{}';
        const parsed = JSON.parse(text);
        return res.json(parsed);
      } catch (modelErr: any) {
        console.warn('draft-whatsapp fallback:', modelErr?.message);
        const greetingMap: Record<string, string> = {
          pt: `Olá equipa comercial da ${businessName},`,
          en: `Hello sales team at ${businessName},`,
          fr: `Bonjour l’équipe commerciale de ${businessName},`,
          sw: `Habari timu ya mauzo ya ${businessName},`,
          ar: `مرحباً بفريق المبيعات في ${businessName}،`,
        };
        const greeting = greetingMap[preferredLanguage] || greetingMap.en;
        const draft = `${greeting}\n\nI discovered your verified profile on AfriTrade Trust. We are commercial buyers from ${buyerCountry} looking to source:\n• Product: ${targetProduct || 'Wholesale goods'}\n• Order volume: ${quantity}\n• Delivery destination: ${targetDestination || buyerCountry}\n\nCould you kindly confirm your wholesale unit price, Minimum Order Quantity (MOQ), and shipping lead time under AfCFTA?\n\nBest regards,\n${buyerName}`;

        return res.json({
          draftMessage: draft,
          greeting,
          keyChecklist: ['Confirm MOQ', 'Request AfCFTA Certificate', 'Incoterm (CIF/FOB)'],
        });
      }
    } catch (err: any) {
      console.error('Error in /api/ai/draft-whatsapp:', err);
      return res.status(500).json({ error: 'WhatsApp draft generation failed' });
    }
  }
);

// Cross-Border Trade & Compliance Evaluator (requires authenticated caller + per-IP quota)
app.post(
  '/api/ai/trade-advisor',
  aiBurstLimiter,
  aiHourlyQuotaLimiter,
  requireAuthenticatedCaller,
  async (req, res) => {
    try {
      const { supplierCountry, buyerCountry, productCategory } = req.body;

      if (!supplierCountry || !buyerCountry || !productCategory) {
        return res.status(400).json({ error: 'Missing trade parameters' });
      }

      const buildFallback = () => ({
        applicableAgreement: `${supplierCountry} - ${buyerCountry} AfCFTA Preferential Trade Protocol`,
        tariffAdvantage: 'Eligible for preferential reduced or zero tariffs under AfCFTA Rules of Origin when certified.',
        requiredDocuments: [
          'AfCFTA Form B Certificate of Origin',
          'Commercial Invoice with 6-digit Harmonized System (HS) Code',
          'National Standards Quality Conformity Certificate',
          'Road Consignment Note (CMR) or Port Bill of Lading',
        ],
        paymentSafetyAdvice: 'Use Pan-African Payment and Settlement System (PAPSS), AfriTrade Trade Escrow, or a Confirmed Letter of Credit.',
        logisticsNote: `Transit between ${supplierCountry} and ${buyerCountry} governed by regional trade corridor customs rules.`,
        buyerSafetyTips: [
          'Verify company registration status with the national commercial registrar',
          'Use escrow or documentary letters of credit for cross-border deposits',
        ],
        groundingSources: [] as Array<{ title: string; uri: string }>,
      });

      if (!ai) {
        return res.json(buildFallback());
      }

      const structuredPrompt = `You are a Senior Pan-African Trade Specialist advising on cross-border commercial transactions between two African nations.
Trade Route:
- Origin/Supplier Country: ${supplierCountry}
- Destination/Buyer Country: ${buyerCountry}
- Product Category: ${productCategory}

Return STRICT JSON matching:
{
  "applicableAgreement": string,
  "tariffAdvantage": string,
  "requiredDocuments": string[],
  "paymentSafetyAdvice": string,
  "logisticsNote": string,
  "buyerSafetyTips": string[]
}`;

      try {
        const [structuredRes, searchGroundedRes] = await Promise.allSettled([
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: structuredPrompt,
            config: {
              responseMimeType: 'application/json',
            },
          }),
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: `Summarize official AfCFTA, SADC, ECOWAS, or EAC customs tariff and trade corridor updates between ${supplierCountry} and ${buyerCountry} for ${productCategory} exports in 2 sentences.`,
            config: {
              tools: [{ googleSearch: {} }],
            },
          }),
        ]);

        let parsed = buildFallback();
        if (structuredRes.status === 'fulfilled' && structuredRes.value.text) {
          const raw = JSON.parse(structuredRes.value.text);
          parsed = {
            applicableAgreement: raw.applicableAgreement || raw.tradeAgreement || parsed.applicableAgreement,
            tariffAdvantage: raw.tariffAdvantage || raw.tariffStatus || parsed.tariffAdvantage,
            requiredDocuments: Array.isArray(raw.requiredDocuments)
              ? raw.requiredDocuments
              : Array.isArray(raw.requiredDocs)
              ? raw.requiredDocs
              : parsed.requiredDocuments,
            paymentSafetyAdvice: raw.paymentSafetyAdvice || raw.paymentRecommendation || parsed.paymentSafetyAdvice,
            logisticsNote: raw.logisticsNote || parsed.logisticsNote,
            buyerSafetyTips: Array.isArray(raw.buyerSafetyTips) ? raw.buyerSafetyTips : parsed.buyerSafetyTips,
            groundingSources: [],
          };
        }

        if (searchGroundedRes.status === 'fulfilled') {
          const chunks = searchGroundedRes.value.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
          const webSources = chunks
            .filter((c: any) => isSafeHttpUrl(c.web?.uri))
            .map((c: any) => ({
              title: c.web.title || c.web.uri,
              uri: c.web.uri,
            }));
          parsed.groundingSources = webSources;
          if (searchGroundedRes.value.text && webSources.length > 0) {
            parsed.logisticsNote = `${parsed.logisticsNote} ${searchGroundedRes.value.text.trim()}`;
          }
        }

        return res.json(parsed);
      } catch (modelErr: any) {
        console.warn('trade-advisor fallback:', modelErr?.message);
        return res.json(buildFallback());
      }
    } catch (err: any) {
      console.error('Error in /api/ai/trade-advisor:', err);
      return res.status(500).json({ error: 'Trade advisor failed' });
    }
  }
);

// Google Maps Grounding Endpoint (per-IP quota enforced; keeps Places API key strictly server-side)
app.post('/api/ai/maps-grounding', aiBurstLimiter, aiHourlyQuotaLimiter, async (req, res) => {
  const { query, lat, lng } = req.body;
  if (!query || typeof query !== 'string' || query.length > 400) {
    return res.status(400).json({ error: 'Valid query is required' });
  }

  if (ai) {
    try {
      const config: any = {
        tools: [{ googleMaps: {} }],
      };

      if (typeof lat === 'number' && typeof lng === 'number' && !Number.isNaN(lat) && !Number.isNaN(lng)) {
        config.toolConfig = {
          retrievalConfig: {
            latLng: { latitude: lat, longitude: lng },
          },
        };
      }

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: query,
        config,
      });

      const metadata = response.candidates?.[0]?.groundingMetadata;
      const chunks = metadata?.groundingChunks || [];
      const mapsSources = chunks
        .filter((c: any) => isSafeHttpUrl(c.maps?.uri))
        .map((c: any) => ({
          title: c.maps.title || 'View on Google Maps',
          uri: c.maps.uri,
          placeId: c.maps.placeId || undefined,
          reviewSnippets: c.maps.placeAnswerSources?.reviewSnippets || [],
        }));

      return res.json({
        text: response.text || '',
        mapsSources,
        googleMapsWidgetContextToken: metadata?.googleMapsWidgetContextToken || null,
      });
    } catch (geminiErr: any) {
      console.warn('Gemini maps-grounding unavailable, trying Places API (New):', geminiErr?.message);
    }
  }

  if (serverMapsApiKey) {
    try {
      const placesBody: any = {
        textQuery: query,
        maxResultCount: 5,
      };
      if (typeof lat === 'number' && typeof lng === 'number' && !Number.isNaN(lat) && !Number.isNaN(lng)) {
        placesBody.locationBias = {
          circle: {
            center: { latitude: lat, longitude: lng },
            radius: 50000.0,
          },
        };
      }

      const placesRes = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': serverMapsApiKey,
          'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.googleMapsUri,places.id',
        },
        body: JSON.stringify(placesBody),
      });

      const placesData = await placesRes.json();
      if (placesRes.status === 429 || placesData?.error?.status === 'RESOURCE_EXHAUSTED') {
        return res.status(429).json({ error: 'quota_exceeded', code: 'RESOURCE_EXHAUSTED' });
      }

      if (Array.isArray(placesData?.places) && placesData.places.length > 0) {
        const mapsSources = placesData.places
          .filter((p: any) => isSafeHttpUrl(p.googleMapsUri))
          .map((p: any) => ({
            title: p.displayName?.text || p.formattedAddress || 'Commercial Hub',
            uri: p.googleMapsUri,
            placeId: p.id,
          }));
        return res.json({
          text: `Verified freight, port, and logistics infrastructure near the selected trade hub:`,
          mapsSources,
        });
      }
    } catch (placesErr: any) {
      console.warn('Places searchText fallback failed:', placesErr?.message);
    }
  }

  return res.json({
    text: 'Regional freight terminals, ports, and customs bonded warehouses support commercial B2B shipments along this trade corridor.',
    mapsSources: [],
  });
});

// Return JSON 404 for unknown /api routes rather than falling through to SPA HTML
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Vite middleware or static serving
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.resolve(__dirname, 'dist')));
  app.get('*', (_req, res) => {
    res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
  });
} else {
  const { createServer } = await import('vite');
  const react = (await import('@vitejs/plugin-react')).default;
  const tailwindcss = (await import('@tailwindcss/vite')).default;

  const pwaVirtualPlugin = {
    name: 'virtual-pwa-register',
    resolveId(id: string) {
      if (id === 'virtual:pwa-register') {
        return '\0virtual:pwa-register';
      }
      if (id === 'virtual:pwa-register/react') {
        return '\0virtual:pwa-register/react';
      }
      return null;
    },
    load(id: string) {
      if (id === '\0virtual:pwa-register') {
        return `
          export function registerSW(options = {}) {
            if (typeof window !== 'undefined' && import.meta.env.PROD && 'serviceWorker' in navigator) {
              window.addEventListener('load', () => {
                navigator.serviceWorker.register('/sw.js')
                  .then((reg) => {
                    if (options.onOfflineReady) options.onOfflineReady();
                  })
                  .catch(() => {});
              });
            }
            return () => {};
          }
        `;
      }
      if (id === '\0virtual:pwa-register/react') {
        return `
          import { useState } from 'react';
          export function useRegisterSW() {
            const [needRefresh, setNeedRefresh] = useState(false);
            const [offlineReady, setOfflineReady] = useState(false);
            return {
              needRefresh: [needRefresh, setNeedRefresh],
              offlineReady: [offlineReady, setOfflineReady],
              updateServiceWorker: () => Promise.resolve(),
            };
          }
        `;
      }
      return null;
    },
  };

  const vite = await createServer({
    root: path.resolve(__dirname),
    configFile: false,
    plugins: [react(), tailwindcss(), pwaVirtualPlugin],
    resolve: {
      alias: {
        '@': path.resolve(__dirname),
      },
    },
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(supabaseUrl),
      'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(supabaseAnonKey),
      'import.meta.env.VITE_GOOGLE_MAPS_API_KEY': JSON.stringify(browserMapsApiKey),
    },
    server: {
      middlewareMode: true,
      hmr: false,
    },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

const PORT = 3000;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`AfriTrade Trust Server running on http://0.0.0.0:${PORT}`);
});
