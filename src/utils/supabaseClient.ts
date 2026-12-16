import { createClient, SupabaseClient, User, Session } from '@supabase/supabase-js';
import {
  BusinessListing,
  SourcingRequest,
  SupplierQuotation,
  PlatformUserAccount,
  BusinessReview,
  SuspiciousListingReport,
  TradeActivityItem,
} from '../types';

let cachedClient: SupabaseClient | null = null;
let realtimeChannel: any = null;
let realtimeChannelSubscribed = false;
let pendingBroadcastQueue: Array<{ event: RealtimeSyncEvent; id?: string }> = [];
let isConfigLoaded = false;
let configuredUrl = '';
let configuredAnonKey = '';
let inMemoryAppSessionToken: string | null = null;

export function setAppSessionToken(token: string | null): void {
  inMemoryAppSessionToken = token && token.trim() ? token.trim() : null;
}

export function getAppSessionToken(): string | null {
  return inMemoryAppSessionToken;
}

export async function getAuthHeaders(): Promise<Record<string, string>> {
  const { session } = await getSupabaseSession();
  if (session?.access_token) {
    return { Authorization: `Bearer ${session.access_token}` };
  }
  if (inMemoryAppSessionToken) {
    return { Authorization: `Bearer ${inMemoryAppSessionToken}` };
  }
  return {};
}

// Load initial credentials from build-time Vite environment variables if available
const buildTimeUrl = (import.meta.env.VITE_SUPABASE_URL as string) || '';
const buildTimeKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string) || '';

if (buildTimeUrl && buildTimeKey) {
  configuredUrl = buildTimeUrl;
  configuredAnonKey = buildTimeKey;
  cachedClient = createClient(configuredUrl, configuredAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
    realtime: {
      params: {
        eventsPerSecond: 10,
      },
    },
  });
  isConfigLoaded = true;
}

/**
 * Initializes or retrieves the active Supabase client.
 * If build-time variables weren't present, fetches runtime credentials from `/api/supabase/config`.
 */
export async function getSupabase(): Promise<SupabaseClient | null> {
  if (cachedClient) return cachedClient;

  try {
    const res = await fetch('/api/supabase/config');
    if (res.ok) {
      const data = await res.json();
      if (data.url && data.anonKey) {
        configuredUrl = data.url;
        configuredAnonKey = data.anonKey;
        cachedClient = createClient(configuredUrl, configuredAnonKey, {
          auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: true,
          },
        });
        isConfigLoaded = true;
        return cachedClient;
      }
    }
  } catch (e) {
    console.debug('[Supabase] Runtime config fetch fallback:', e);
  }

  return cachedClient;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(configuredUrl && configuredAnonKey);
}

export async function ensureSupabaseConfigured(): Promise<boolean> {
  if (cachedClient) return true;
  const client = await getSupabase();
  return Boolean(client);
}

export function getSupabaseProjectUrl(): string {
  return configuredUrl;
}

/**
 * Realtime Notification Synchronization
 * Sends ONLY lightweight notification signals (event + optional record ID, never PII or full payloads)
 * and listens to both broadcast signals and PostgreSQL row changes so clients re-fetch authoritative state.
 */
export type RealtimeSyncEvent =
  | 'BUSINESS_ADDED'
  | 'BUSINESS_UPDATED'
  | 'BUSINESS_DELETED'
  | 'RFQ_POSTED'
  | 'RFQ_STATUS_TOGGLED'
  | 'RFQ_DELETED'
  | 'QUOTE_SUBMITTED'
  | 'QUOTE_DELETED'
  | 'USER_STATUS_UPDATED'
  | 'USER_DELETED'
  | 'REPORT_UPDATED'
  | 'REPORT_DELETED'
  | 'CLAIM_SUBMITTED'
  | 'REVIEW_ADDED'
  | 'ACTIVITY_LOGGED'
  | 'FORCE_SYNC';

export interface RealtimeSyncPayload {
  event: RealtimeSyncEvent;
  data?: { id?: string };
  timestamp: string;
  senderId?: string;
  source?: 'broadcast' | 'db';
}

const VALID_REALTIME_EVENTS = new Set<RealtimeSyncEvent>([
  'BUSINESS_ADDED',
  'BUSINESS_UPDATED',
  'BUSINESS_DELETED',
  'RFQ_POSTED',
  'RFQ_STATUS_TOGGLED',
  'RFQ_DELETED',
  'QUOTE_SUBMITTED',
  'QUOTE_DELETED',
  'USER_STATUS_UPDATED',
  'USER_DELETED',
  'REPORT_UPDATED',
  'REPORT_DELETED',
  'CLAIM_SUBMITTED',
  'REVIEW_ADDED',
  'ACTIVITY_LOGGED',
  'FORCE_SYNC',
]);

const CLIENT_INSTANCE_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `client_${crypto.randomUUID().slice(0, 12)}`
    : `client_${Math.random().toString(36).substring(2, 11)}`;

function extractSafeRecordId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = (raw as { id?: unknown }).id;
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  return trimmed.length > 0 && trimmed.length <= 120 ? trimmed : undefined;
}

async function flushPendingBroadcasts(): Promise<void> {
  if (!realtimeChannel || !realtimeChannelSubscribed || pendingBroadcastQueue.length === 0) return;
  const queued = pendingBroadcastQueue.splice(0, pendingBroadcastQueue.length);
  for (const item of queued) {
    try {
      await realtimeChannel.send({
        type: 'broadcast',
        event: 'marketplace_update',
        payload: {
          event: item.event,
          data: item.id ? { id: item.id } : undefined,
          timestamp: new Date().toISOString(),
          senderId: CLIENT_INSTANCE_ID,
        },
      });
    } catch (err) {
      console.debug('[Supabase Realtime] Queued broadcast failed:', err);
    }
  }
}

export async function initRealtimeBroadcast(
  onReceive: (payload: RealtimeSyncPayload) => void,
  onReconnect?: () => void
): Promise<() => void> {
  const client = await getSupabase();
  if (!client) {
    return () => {};
  }

  try {
    if (realtimeChannel) {
      realtimeChannel.unsubscribe();
      realtimeChannel = null;
      realtimeChannelSubscribed = false;
    }

    let hasSubscribedOnce = false;
    const channel = client.channel('afritrade_realtime', {
      config: {
        broadcast: { ack: false, self: false },
      },
    });
    realtimeChannel = channel;

    const emitDbSignal = (event: RealtimeSyncEvent, id?: string) => {
      onReceive({
        event,
        data: id ? { id } : undefined,
        timestamp: new Date().toISOString(),
        source: 'db',
      });
    };

    channel
      .on('broadcast', { event: 'marketplace_update' }, ({ payload }: { payload: any }) => {
        if (!payload || payload.senderId === CLIENT_INSTANCE_ID) return;
        if (!VALID_REALTIME_EVENTS.has(payload.event)) return;
        const safeId = extractSafeRecordId(payload.data);
        onReceive({
          event: payload.event,
          data: safeId ? { id: safeId } : undefined,
          timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
          senderId: typeof payload.senderId === 'string' ? payload.senderId : undefined,
          source: 'broadcast',
        });
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'businesses' }, (change: any) => {
        const id = extractSafeRecordId(change?.new) || extractSafeRecordId(change?.old);
        const ev: RealtimeSyncEvent =
          change?.eventType === 'INSERT'
            ? 'BUSINESS_ADDED'
            : change?.eventType === 'DELETE'
            ? 'BUSINESS_DELETED'
            : 'BUSINESS_UPDATED';
        emitDbSignal(ev, id);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sourcing_requests' }, (change: any) => {
        const id = extractSafeRecordId(change?.new) || extractSafeRecordId(change?.old);
        const ev: RealtimeSyncEvent =
          change?.eventType === 'INSERT'
            ? 'RFQ_POSTED'
            : change?.eventType === 'DELETE'
            ? 'RFQ_DELETED'
            : 'RFQ_STATUS_TOGGLED';
        emitDbSignal(ev, id);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'business_reviews' }, (change: any) => {
        const bizId =
          typeof change?.new?.business_id === 'string'
            ? change.new.business_id
            : typeof change?.old?.business_id === 'string'
            ? change.old.business_id
            : undefined;
        emitDbSignal('REVIEW_ADDED', bizId);
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'trade_activities' }, (change: any) => {
        emitDbSignal('ACTIVITY_LOGGED', extractSafeRecordId(change?.new));
      })
      .subscribe((status: string) => {
        if (realtimeChannel !== channel) return;
        if (status === 'SUBSCRIBED') {
          realtimeChannelSubscribed = true;
          void flushPendingBroadcasts();
          if (hasSubscribedOnce) {
            onReconnect?.();
          }
          hasSubscribedOnce = true;
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          realtimeChannelSubscribed = false;
        }
      });

    return () => {
      if (realtimeChannel === channel) {
        realtimeChannel = null;
        realtimeChannelSubscribed = false;
      }
      channel.unsubscribe();
    };
  } catch (err) {
    console.warn('[Supabase Realtime] Subscription error:', err);
    return () => {};
  }
}

/**
 * Broadcast a lightweight notification signal (event + optional record ID only; zero PII/payloads)
 * so connected clients re-fetch authoritative state from Supabase / server endpoints.
 */
export async function broadcastRealtimeUpdate(event: RealtimeSyncEvent, data?: { id?: string } | any): Promise<void> {
  const safeId = extractSafeRecordId(data);
  if (!realtimeChannel || !realtimeChannelSubscribed) {
    if (!isSupabaseConfigured()) {
      await getSupabase();
      if (!isSupabaseConfigured()) return;
    }
    if (pendingBroadcastQueue.length < 20) {
      pendingBroadcastQueue.push({ event, id: safeId });
    }
    return;
  }

  try {
    await realtimeChannel.send({
      type: 'broadcast',
      event: 'marketplace_update',
      payload: {
        event,
        data: safeId ? { id: safeId } : undefined,
        timestamp: new Date().toISOString(),
        senderId: CLIENT_INSTANCE_ID,
      },
    });
  } catch (err) {
    console.debug('[Supabase Realtime] Broadcast failed:', err);
  }
}

/**
 * Supabase Platform Authentication Helpers
 */
const PENDING_VERIFY_EMAIL_KEY = 'afritrade_pending_verify_email';

export function getPendingVerificationEmail(): string {
  if (typeof window === 'undefined') return '';
  try {
    return (window.sessionStorage.getItem(PENDING_VERIFY_EMAIL_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function setPendingVerificationEmail(email: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const trimmed = email?.trim() || '';
    if (trimmed) {
      window.sessionStorage.setItem(PENDING_VERIFY_EMAIL_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(PENDING_VERIFY_EMAIL_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
}

export function isUserEmailVerified(user: User | null | undefined): boolean {
  if (!user) return false;
  return Boolean(user.email_confirmed_at || user.confirmed_at);
}

export function isEmailNotConfirmedError(message?: string | null): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes('email not confirmed') ||
    lower.includes('email_not_confirmed') ||
    lower.includes('confirm your email') ||
    lower.includes('not confirmed')
  );
}

export async function signUpWithSupabase(
  email: string,
  pass: string,
  metadata?: { name?: string; role?: 'merchant' | 'buyer'; organization?: string; country?: string },
  authOptions?: { emailRedirectTo?: string }
): Promise<{ user: User | null; session: Session | null; error: string | null }> {
  const client = await getSupabase();
  if (!client) {
    return { user: null, session: null, error: 'Supabase is not configured' };
  }

  const { data, error } = await client.auth.signUp({
    email: email.trim(),
    password: pass,
    options: {
      data: metadata || {},
      ...(authOptions?.emailRedirectTo ? { emailRedirectTo: authOptions.emailRedirectTo } : {}),
    },
  });

  return {
    user: data?.user || null,
    session: data?.session || null,
    error: error ? error.message : null,
  };
}

export async function resendVerificationEmail(
  email: string,
  emailRedirectTo?: string
): Promise<{ ok: boolean; error: string | null }> {
  const client = await getSupabase();
  if (!client) {
    return { ok: false, error: 'Cloud authentication service is not configured.' };
  }
  const trimmed = email.trim();
  if (!trimmed) {
    return { ok: false, error: 'Please provide an email address.' };
  }
  try {
    const { error } = await client.auth.resend({
      type: 'signup',
      email: trimmed,
      options: emailRedirectTo ? { emailRedirectTo } : undefined,
    });
    if (error) {
      return { ok: false, error: error.message };
    }
    return { ok: true, error: null };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Unable to resend verification email right now.' };
  }
}

export async function signInWithSupabase(
  email: string,
  pass: string
): Promise<{ user: User | null; session: Session | null; error: string | null }> {
  const client = await getSupabase();
  if (!client) {
    return { user: null, session: null, error: 'Supabase is not configured' };
  }

  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim(),
    password: pass,
  });

  return {
    user: data?.user || null,
    session: data?.session || null,
    error: error ? error.message : null,
  };
}

export async function getSupabaseSession(): Promise<{ user: User | null; session: Session | null }> {
  const client = await getSupabase();
  if (!client) {
    return { user: null, session: null };
  }
  try {
    const { data } = await client.auth.getSession();
    return {
      user: data?.session?.user || null,
      session: data?.session || null,
    };
  } catch {
    return { user: null, session: null };
  }
}

export async function refreshSupabaseUser(): Promise<{
  user: User | null;
  session: Session | null;
  error: string | null;
}> {
  const client = await getSupabase();
  if (!client) {
    return { user: null, session: null, error: 'Cloud authentication service is not configured.' };
  }
  try {
    const { data: sessionData, error: sessionErr } = await client.auth.getSession();
    if (sessionErr) {
      return { user: null, session: null, error: sessionErr.message };
    }
    let session = sessionData?.session || null;
    if (!session) {
      return { user: null, session: null, error: null };
    }
    const { data: userData, error: userErr } = await client.auth.getUser();
    if (userErr) {
      return { user: session.user || null, session, error: userErr.message };
    }
    let user = userData?.user || session.user || null;
    if (user && !isUserEmailVerified(user)) {
      const { data: refreshed } = await client.auth.refreshSession();
      if (refreshed?.session) {
        session = refreshed.session;
        user = refreshed.user || refreshed.session.user || user;
      }
    }
    return { user, session, error: null };
  } catch (err: any) {
    return { user: null, session: null, error: err?.message || 'Unable to verify account status right now.' };
  }
}

export async function subscribeToSupabaseAuth(
  callback: (event: string, session: Session | null) => void
): Promise<() => void> {
  const client = await getSupabase();
  if (!client) return () => {};
  const { data } = client.auth.onAuthStateChange((event, session) => {
    callback(event, session);
  });
  return () => {
    data?.subscription?.unsubscribe();
  };
}

export async function signOutSupabase(): Promise<void> {
  setAppSessionToken(null);
  setPendingVerificationEmail(null);
  const client = await getSupabase();
  if (client) {
    try {
      await client.auth.signOut();
    } catch (e) {
      console.warn('Sign out error:', e);
    }
  }
}

/**
 * Rotate all stored authentication tokens & cached credentials.
 */
export async function rotateAllPlatformSessions(adminToken?: string): Promise<void> {
  setAppSessionToken(null);
  // Sign out from Supabase
  await signOutSupabase();

  // Revoke server-side admin tokens if caller holds an active admin token
  if (adminToken) {
    try {
      await fetch('/api/admin/rotate-sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
        },
      });
    } catch (e) {
      console.warn('Error rotating server admin sessions:', e);
    }
  }

  // Clear local non-admin auth cache and Supabase storage key
  try {
    localStorage.removeItem('afritrade_auth_session');
    localStorage.removeItem('sb-' + configuredUrl.replace(/https?:\/\//, '').split('.')[0] + '-auth-token');
  } catch (e) {
    console.warn('Error clearing local sessions during rotation:', e);
  }

  // Notify connected peers to re-sync from authoritative server state
  await broadcastRealtimeUpdate('FORCE_SYNC');
}

export interface SupabaseVerificationReport {
  timestamp: string;
  url: string;
  tables: Record<string, { status: 'OK' | 'ERROR'; message?: string; count?: number }>;
  realtimeStatus: string;
  isAllHealthy: boolean;
  serviceRoleConfigured?: boolean;
  sessionSecretConfigured?: boolean;
  resendConfigured?: boolean;
  pinColumnProtected?: boolean | null;
  hardenedSchemaApplied?: boolean;
  usedAdminDiagnostics?: boolean;
}

export interface AdminSnapshotClaim {
  id: string;
  businessId: string;
  businessName: string;
  claimantUserId?: string | null;
  claimantName: string;
  claimantRole: string;
  officialEmail: string;
  proofType: string;
  otpVerified: boolean;
  status: 'pending_otp' | 'pending_review' | 'approved' | 'rejected';
  adminNotes?: string;
  reviewedAt?: string;
  createdAt: string;
}

export interface AdminSnapshotData {
  configured: boolean;
  serviceRoleConfigured: boolean;
  persistedToCloud: boolean;
  pinColumnProtected?: boolean | null;
  hardenedSchemaApplied?: boolean;
  businesses: BusinessListing[] | null;
  sourcingRequests: SourcingRequest[] | null;
  quotations: SupplierQuotation[] | null;
  users: PlatformUserAccount[] | null;
  reports: SuspiciousListingReport[] | null;
  claims: AdminSnapshotClaim[];
  activities: TradeActivityItem[] | null;
  errors?: Record<string, string>;
  syncedAt: string;
}

/**
 * Fetches the authoritative full platform snapshot via the authenticated Super Admin
 * server endpoint (uses SUPABASE_SERVICE_ROLE_KEY, strips security_pin and otp_hash).
 */
export async function fetchAdminSnapshot(adminToken: string): Promise<AdminSnapshotData | null> {
  if (!adminToken) return null;
  try {
    const res = await fetch('/api/admin/snapshot', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (!res.ok) return null;
    const data = await res.json();

    const reviewsByBiz: Record<string, BusinessReview[]> = {};
    if (Array.isArray(data?.reviews)) {
      for (const row of data.reviews) {
        if (!row?.business_id) continue;
        if (!reviewsByBiz[row.business_id]) reviewsByBiz[row.business_id] = [];
        reviewsByBiz[row.business_id].push({
          id: row.id,
          authorName: row.author_name,
          authorCompany: row.author_company || undefined,
          authorRole: row.author_role === 'seller' ? 'seller' : 'buyer',
          rating: Number(row.rating || 5),
          comment: row.comment || '',
          createdAt: row.created_at || new Date().toISOString(),
          verifiedTransaction: Boolean(row.verified_transaction),
        });
      }
    }

    const mappedBusinesses = Array.isArray(data?.businesses)
      ? data.businesses.map((row: any) => {
          const biz = rowToBusiness(row);
          if (reviewsByBiz[biz.id]) {
            biz.reviews = reviewsByBiz[biz.id];
          }
          return biz;
        })
      : null;

    return {
      configured: Boolean(data?.configured),
      serviceRoleConfigured: Boolean(data?.serviceRoleConfigured),
      persistedToCloud: Boolean(data?.persistedToCloud),
      pinColumnProtected: data?.pinColumnProtected ?? null,
      hardenedSchemaApplied: Boolean(data?.hardenedSchemaApplied),
      businesses: mappedBusinesses,
      sourcingRequests: Array.isArray(data?.sourcingRequests) ? data.sourcingRequests.map(rowToRFQ) : null,
      quotations: Array.isArray(data?.quotations) ? data.quotations.map(rowToQuotation) : null,
      users: Array.isArray(data?.users) ? data.users.map(rowToPlatformUser) : null,
      reports: Array.isArray(data?.reports) ? data.reports.map(rowToReport) : null,
      claims: Array.isArray(data?.claims) ? data.claims : [],
      activities: Array.isArray(data?.activities) ? data.activities.map(rowToTradeActivity) : null,
      errors: data?.errors || {},
      syncedAt: data?.syncedAt || new Date().toISOString(),
    };
  } catch (e) {
    console.warn('[Admin] fetchAdminSnapshot error:', e);
    return null;
  }
}

/**
 * Diagnostic runner that checks Supabase tables and Realtime status live.
 * When an admin token is provided, uses the server-side /api/admin/diagnostics endpoint
 * so RLS-protected tables and schema hardening are verified accurately.
 */
export async function verifySupabaseDeployment(adminToken?: string): Promise<SupabaseVerificationReport> {
  const client = await getSupabase();
  const report: SupabaseVerificationReport = {
    timestamp: new Date().toISOString(),
    url: configuredUrl,
    tables: {},
    realtimeStatus: 'CONNECTING',
    isAllHealthy: false,
  };

  if (adminToken) {
    try {
      const diagRes = await fetch('/api/admin/diagnostics', {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (diagRes.ok) {
        const diag = await diagRes.json();
        report.usedAdminDiagnostics = true;
        report.serviceRoleConfigured = Boolean(diag.serviceRoleConfigured);
        report.sessionSecretConfigured = Boolean(diag.sessionSecretConfigured);
        report.resendConfigured = Boolean(diag.resendConfigured);
        report.pinColumnProtected = diag.pinColumnProtected ?? null;
        report.hardenedSchemaApplied = Boolean(diag.hardenedSchemaApplied);
        if (diag.tables && typeof diag.tables === 'object') {
          report.tables = diag.tables;
        }
      }
    } catch (e) {
      console.debug('[Admin] Diagnostics fetch failed:', e);
    }
  }

  if (!client) {
    report.realtimeStatus = 'NOT_CONFIGURED';
    return report;
  }

  if (Object.keys(report.tables).length === 0) {
    const publicTables = ['businesses', 'products', 'sourcing_requests', 'business_reviews', 'trade_activities'];
    for (const table of publicTables) {
      try {
        const { data, error } = await client.from(table).select('id').limit(1);
        if (error) {
          report.tables[table] = { status: 'ERROR', message: error.message };
        } else {
          report.tables[table] = { status: 'OK', count: data ? data.length : 0 };
        }
      } catch (e: any) {
        report.tables[table] = { status: 'ERROR', message: e.message || 'Query failed' };
      }
    }
  }

  // Check Realtime channel
  try {
    const testChannel = client.channel(`verify_run_${Date.now()}`);
    report.realtimeStatus = await new Promise<string>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          testChannel.unsubscribe();
          resolve('TIMED_OUT');
        }
      }, 4500);
      testChannel.subscribe((status: string) => {
        if (!settled && (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT')) {
          settled = true;
          clearTimeout(timer);
          testChannel.unsubscribe();
          resolve(status);
        }
      });
    });
  } catch {
    report.realtimeStatus = 'ERROR';
  }

  const entries = Object.values(report.tables);
  const allTablesOk = entries.length > 0 && entries.every((t) => t.status === 'OK');
  const securityOk = report.usedAdminDiagnostics
    ? Boolean(report.serviceRoleConfigured && report.hardenedSchemaApplied)
    : true;
  report.isAllHealthy = allTablesOk && securityOk && report.realtimeStatus === 'SUBSCRIBED';
  return report;
}

/**
 * ============================================================================
 * ROW CONVERTERS (Maps Supabase PostgreSQL records to TypeScript Domain Types)
 * ============================================================================
 */
export function rowToBusiness(row: any): BusinessListing {
  return {
    id: row.id,
    name: row.name,
    tagline: row.tagline || '',
    taglinePt: row.tagline_pt,
    taglineFr: row.tagline_fr,
    taglineSw: row.tagline_sw,
    taglineAr: row.tagline_ar,
    country: row.country,
    countryCode: row.country_code,
    city: row.city,
    address: row.address || '',
    gpsCoordinates:
      row.latitude && row.longitude
        ? { lat: Number(row.latitude), lng: Number(row.longitude) }
        : undefined,
    primaryLanguage: (row.primary_language || 'en') as any,
    supportedLanguages: (row.supported_languages || ['en']) as any,
    businessType: (row.business_type || 'manufacturer') as any,
    industry: row.industry,
    phone: row.phone || '',
    whatsappNumber: row.whatsapp_number || row.phone || '',
    email: row.email || '',
    website: row.website,
    yearEstablished: row.year_established || 2022,
    employeeCount: row.employee_count || '25-50 employees',
    verification: {
      ...(row.verification_details && typeof row.verification_details === 'object'
        ? row.verification_details
        : {}),
      tier: row.verification_tier || 'unverified',
      registeredEntityName: row.registered_entity_name || row.name,
      registrationNumber: row.registration_number || `REG-${row.id.slice(-6)}`,
      registrarAuthority: row.registrar_authority || 'National Commercial Registry',
      registrationYear: row.registration_year || row.year_established || 2022,
      phoneVerified: Boolean(row.phone_verified),
      emailVerified: Boolean(row.email_verified),
      physicalSiteAudited: Boolean(row.physical_site_audited),
      auditDate: row.audit_date || '',
      auditorName: row.auditor_name,
      independentCertifications: row.independent_certifications || [],
      selfClaimedCertifications: row.self_claimed_certifications || [],
      verificationBadgeUrl: row.verification_badge_url,
      suspiciousReportsCount: row.suspicious_reports_count || 0,
    },
    tradeReadiness:
      row.trade_readiness && Object.keys(row.trade_readiness).length > 0
        ? row.trade_readiness
        : {
            afcftaRegistered: Boolean(row.afcfta_registered),
            countriesServed: row.countries_served || [row.country],
            exportExperienceYears: row.export_experience_years || 2,
            incoterms: row.incoterms || ['FOB', 'CIF'],
            acceptedPaymentMethods: row.accepted_payment_methods || [
              'Trade Escrow / AfriTrade',
              'Bank Wire (SWIFT)',
            ],
            tradeDocumentsReady: row.trade_documents_ready || [
              'Certificate of Origin',
              'Commercial Invoice',
            ],
            mainCorridors: row.main_corridors || [],
          },
    products: Array.isArray(row.products) ? row.products : [],
    about: row.about || `${row.name} is a listed enterprise operating in ${row.country}.`,
    aboutPt: row.about_pt,
    aboutFr: row.about_fr,
    aboutSw: row.about_sw,
    aboutAr: row.about_ar,
    coverImage:
      row.cover_image ||
      'https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=1200&q=80',
    logoImage:
      row.logo_image ||
      'https://images.unsplash.com/photo-1563986768609-322da13575f3?auto=format&fit=crop&w=200&q=80',
    rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : 0,
    reviewCount: row.review_count || 0,
    claimedByOwner: Boolean(row.claimed_by_owner),
    isSMEStorefront: Boolean(row.is_sme_storefront),
    viewsCount: row.views_count || 0,
    whatsappClicksCount: row.whatsapp_clicks_count || 0,
    rfqsReceivedCount: row.rfqs_received_count || 0,
  };
}

export function rowToRFQ(row: any): SourcingRequest {
  return {
    id: row.id,
    title: row.title,
    titlePt: row.title_pt,
    titleFr: row.title_fr,
    titleSw: row.title_sw,
    titleAr: row.title_ar,
    buyerName: row.buyer_name,
    buyerCompany: row.buyer_company,
    buyerCountry: row.buyer_country,
    buyerCountryCode: row.buyer_country_code,
    targetDestination: row.target_destination,
    category: row.category,
    quantityNeeded: row.quantity_needed,
    targetBudgetUSD: Number(row.target_budget_usd || 0),
    requiredCertifications: row.required_certifications || [],
    preferredIncoterm: row.preferred_incoterm || 'FOB',
    deadlineDate: row.deadline_date || '',
    description: row.description || '',
    postedDate: row.created_at
      ? new Date(row.created_at).toISOString().split('T')[0]
      : new Date().toISOString().split('T')[0],
    status: row.status || 'open',
    whatsappContact: row.whatsapp_contact,
    quotationsReceivedCount: row.quotations_received_count || 0,
  };
}

export function rowToQuotation(row: any): SupplierQuotation {
  return {
    id: row.id,
    rfqId: row.rfq_id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    supplierCountry: row.supplier_country,
    unitPriceUSD: Number(row.unit_price_usd),
    totalPriceUSD: Number(row.total_price_usd),
    moq: row.moq || '500 units',
    leadTimeDays: row.lead_time_days || 7,
    incoterm: row.incoterm || 'FOB',
    paymentTerms: row.payment_terms || 'Trade Escrow',
    afcftaTariffEligible: Boolean(row.afcfta_tariff_eligible),
    notes: row.notes || '',
    submittedDate: row.created_at
      ? new Date(row.created_at).toISOString().split('T')[0]
      : new Date().toISOString().split('T')[0],
  };
}

export function rowToPlatformUser(row: any): PlatformUserAccount {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || '',
    role: row.role || 'merchant',
    status: row.status || 'active',
    country: row.country,
    countryCode: row.country_code,
    organizationName: row.organization_name,
    businessId: row.business_id,
    verificationTier: row.verification_tier || 'unverified',
    createdAt: row.created_at || new Date().toISOString(),
    lastLoginAt: row.last_login_at,
    notes: row.notes,
  };
}

export function rowToReport(row: any): SuspiciousListingReport {
  return {
    id: row.id,
    businessId: row.business_id || '',
    businessName: row.business_name || 'Listed Enterprise',
    reason: (row.reason || 'other') as SuspiciousListingReport['reason'],
    description: row.description || '',
    reporterContact: row.reporter_contact || '',
    createdAt: row.created_at || new Date().toISOString(),
    status: (row.status || 'investigating') as SuspiciousListingReport['status'],
  };
}

export function rowToTradeActivity(row: any): TradeActivityItem {
  const created = row.created_at ? new Date(row.created_at) : new Date();
  return {
    id: row.id,
    type: (row.type || 'verification') as TradeActivityItem['type'],
    title: row.title || '',
    description: row.description || '',
    country: row.country || '',
    countryCode: row.country_code || '',
    timestamp: created.toISOString().split('T')[0],
    valueUSD: row.value_usd !== null && row.value_usd !== undefined ? Number(row.value_usd) : undefined,
    partnerCountry: row.partner_country || undefined,
    verifiedBadge: row.verified_badge || undefined,
  };
}

/**
 * ============================================================================
 * FETCH DATA FROM SUPABASE POSTGRESQL (Auto-loads into React State)
 * ============================================================================
 */
const BUSINESS_PUBLIC_COLUMNS = [
  'id',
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
].join(',');

const PLATFORM_USER_PUBLIC_COLUMNS = [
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

async function getCurrentAuthUserId(client: SupabaseClient): Promise<string | null> {
  try {
    const { data } = await client.auth.getUser();
    return data?.user?.id || null;
  } catch {
    return null;
  }
}

/**
 * Registers a hashed Security PIN on the server for a newly onboarded business.
 */
export async function registerBusinessPin(
  businessId: string,
  pin: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const headers = await getAuthHeaders();
    const res = await fetch('/api/merchant/register-pin', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ businessId, pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data?.error || 'Could not register Security PIN.' };
    }
    if (typeof data?.token === 'string') {
      setAppSessionToken(data.token);
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error registering Security PIN.' };
  }
}

/**
 * Verifies a merchant's Security PIN strictly server-side against its salted hash.
 * Case-sensitive, constant-time, and rate/attempt limited on the server.
 */
export async function verifyBusinessPin(
  businessId: string,
  enteredPin: string
): Promise<{ valid: boolean; error?: string }> {
  const cleanEntered = enteredPin.trim();
  if (!businessId || !cleanEntered) {
    return { valid: false, error: 'Security PIN is required.' };
  }

  try {
    const res = await fetch('/api/merchant/verify-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessId, pin: cleanEntered }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.valid === true) {
      if (typeof data?.token === 'string') {
        setAppSessionToken(data.token);
      }
      return { valid: true };
    }
    return {
      valid: false,
      error: data?.error || 'Invalid Security PIN for the selected business.',
    };
  } catch {
    return { valid: false, error: 'Unable to reach PIN verification service.' };
  }
}

export async function fetchBusinessesResult(): Promise<{ ok: boolean; data: BusinessListing[] }> {
  const client = await getSupabase();
  if (!client) return { ok: false, data: [] };
  try {
    const { data, error } = await client
      .from('businesses')
      .select(BUSINESS_PUBLIC_COLUMNS)
      .order('created_at', { ascending: false });
    if (error || !data) return { ok: false, data: [] };
    return { ok: true, data: data.map(rowToBusiness) };
  } catch (e) {
    console.debug('[Supabase] fetchBusinessesResult error:', e);
    return { ok: false, data: [] };
  }
}

export async function fetchBusinessesFromSupabase(): Promise<BusinessListing[]> {
  const res = await fetchBusinessesResult();
  return res.data;
}

export async function fetchBusinessByIdFromSupabase(businessId: string): Promise<BusinessListing | null> {
  if (!businessId) return null;
  const client = await getSupabase();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('businesses')
      .select(BUSINESS_PUBLIC_COLUMNS)
      .eq('id', businessId)
      .maybeSingle();
    if (error || !data) return null;
    return rowToBusiness(data);
  } catch (e) {
    console.debug('[Supabase] fetchBusinessByIdFromSupabase error:', e);
    return null;
  }
}

export async function fetchRFQsResult(): Promise<{ ok: boolean; data: SourcingRequest[] }> {
  const client = await getSupabase();
  if (!client) return { ok: false, data: [] };
  try {
    const { data, error } = await client
      .from('sourcing_requests')
      .select('*')
      .order('created_at', { ascending: false });
    if (error || !data) return { ok: false, data: [] };
    return { ok: true, data: data.map(rowToRFQ) };
  } catch (e) {
    console.debug('[Supabase] fetchRFQsResult error:', e);
    return { ok: false, data: [] };
  }
}

export async function fetchRFQsFromSupabase(): Promise<SourcingRequest[]> {
  const res = await fetchRFQsResult();
  return res.data;
}

export async function fetchRFQByIdFromSupabase(rfqId: string): Promise<SourcingRequest | null> {
  if (!rfqId) return null;
  const client = await getSupabase();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('sourcing_requests')
      .select('*')
      .eq('id', rfqId)
      .maybeSingle();
    if (error || !data) return null;
    return rowToRFQ(data);
  } catch (e) {
    console.debug('[Supabase] fetchRFQByIdFromSupabase error:', e);
    return null;
  }
}

export async function fetchQuotationsFromSupabase(): Promise<SupplierQuotation[]> {
  const client = await getSupabase();
  if (!client) return [];
  try {
    const { data, error } = await client
      .from('quotations')
      .select('*')
      .order('created_at', { ascending: false });
    if (error || !data) return [];
    return data.map(rowToQuotation);
  } catch (e) {
    console.debug('[Supabase] fetchQuotationsFromSupabase error:', e);
    return [];
  }
}

export async function fetchPlatformUsersFromSupabase(): Promise<PlatformUserAccount[]> {
  const client = await getSupabase();
  if (!client) return [];
  try {
    const { data, error } = await client
      .from('platform_users')
      .select(PLATFORM_USER_PUBLIC_COLUMNS)
      .order('created_at', { ascending: false });
    if (error || !data) return [];
    return data.map(rowToPlatformUser);
  } catch (e) {
    console.debug('[Supabase] fetchPlatformUsersFromSupabase error:', e);
    return [];
  }
}

export async function fetchReviewsByBusinessFromSupabase(): Promise<Record<string, BusinessReview[]>> {
  const client = await getSupabase();
  if (!client) return {};
  try {
    const { data, error } = await client
      .from('business_reviews')
      .select('id,business_id,author_name,author_company,author_role,rating,comment,verified_transaction,created_at')
      .eq('status', 'published')
      .order('created_at', { ascending: false });
    if (error || !data) return {};
    const grouped: Record<string, BusinessReview[]> = {};
    for (const row of data) {
      if (!row.business_id) continue;
      if (!grouped[row.business_id]) grouped[row.business_id] = [];
      grouped[row.business_id].push({
        id: row.id,
        authorName: row.author_name,
        authorCompany: row.author_company || undefined,
        authorRole: (row.author_role === 'seller' ? 'seller' : 'buyer'),
        rating: Number(row.rating || 5),
        comment: row.comment || '',
        createdAt: row.created_at || new Date().toISOString(),
        verifiedTransaction: Boolean(row.verified_transaction),
      });
    }
    return grouped;
  } catch (e) {
    console.debug('[Supabase] fetchReviewsByBusinessFromSupabase error:', e);
    return {};
  }
}

export async function fetchReportsFromSupabase(): Promise<SuspiciousListingReport[]> {
  const client = await getSupabase();
  if (!client) return [];
  try {
    const { data, error } = await client
      .from('suspicious_reports')
      .select('*')
      .order('created_at', { ascending: false });
    if (error || !data) return [];
    return data.map(rowToReport);
  } catch (e) {
    console.debug('[Supabase] fetchReportsFromSupabase error:', e);
    return [];
  }
}

export async function fetchTradeActivitiesResult(): Promise<{ ok: boolean; data: TradeActivityItem[] }> {
  const client = await getSupabase();
  if (!client) return { ok: false, data: [] };
  try {
    const { data, error } = await client
      .from('trade_activities')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error || !data) return { ok: false, data: [] };
    return { ok: true, data: data.map(rowToTradeActivity) };
  } catch (e) {
    console.debug('[Supabase] fetchTradeActivitiesResult error:', e);
    return { ok: false, data: [] };
  }
}

export async function fetchTradeActivitiesFromSupabase(): Promise<TradeActivityItem[]> {
  const res = await fetchTradeActivitiesResult();
  return res.data;
}

/**
 * ============================================================================
 * PERSIST DATA TO SUPABASE POSTGRESQL
 * ============================================================================
 */

/**
 * Maps editable merchant business fields only.
 * Privileged verification tiers, ratings, review counts, claim flags, and PINs
 * are excluded here and enforced server-side / via service_role triggers.
 */
const SAFE_CLIENT_DATA_IMAGE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;

function sanitizeClientHttpUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? trimmed : null;
  } catch {
    return null;
  }
}

function sanitizeClientImageUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const httpUrl = sanitizeClientHttpUrl(trimmed);
  if (httpUrl) return httpUrl;
  return trimmed.length <= 600_000 && SAFE_CLIENT_DATA_IMAGE.test(trimmed) ? trimmed : null;
}

export function businessToPayload(b: BusinessListing) {
  return {
    name: b.name,
    tagline: b.tagline,
    tagline_pt: b.taglinePt,
    tagline_fr: b.taglineFr,
    tagline_sw: b.taglineSw,
    tagline_ar: b.taglineAr,
    country: b.country,
    country_code: b.countryCode,
    city: b.city,
    address: b.address,
    latitude: b.gpsCoordinates?.lat || null,
    longitude: b.gpsCoordinates?.lng || null,
    primary_language: b.primaryLanguage || 'en',
    supported_languages: b.supportedLanguages || ['en'],
    business_type: b.businessType || 'manufacturer',
    industry: b.industry,
    phone: b.phone,
    whatsapp_number: b.whatsappNumber,
    email: b.email,
    website: sanitizeClientHttpUrl(b.website),
    year_established: b.yearEstablished,
    employee_count: b.employeeCount,
    registered_entity_name: b.verification?.registeredEntityName || b.name,
    registration_number: b.verification?.registrationNumber || '',
    registrar_authority: b.verification?.registrarAuthority || '',
    registration_year: b.verification?.registrationYear || 2022,
    afcfta_registered: b.tradeReadiness?.afcftaRegistered ?? true,
    countries_served: b.tradeReadiness?.countriesServed || [],
    export_experience_years: b.tradeReadiness?.exportExperienceYears || 0,
    incoterms: b.tradeReadiness?.incoterms || ['FOB'],
    accepted_payment_methods: b.tradeReadiness?.acceptedPaymentMethods || [],
    trade_documents_ready: b.tradeReadiness?.tradeDocumentsReady || [],
    main_corridors: b.tradeReadiness?.mainCorridors || [],
    cover_image: sanitizeClientImageUrl(b.coverImage),
    logo_image: sanitizeClientImageUrl(b.logoImage),
    about: b.about,
    about_pt: b.aboutPt,
    about_fr: b.aboutFr,
    about_sw: b.aboutSw,
    about_ar: b.aboutAr,
    is_sme_storefront: b.isSMEStorefront ?? false,
    products: b.products || [],
    trade_readiness: b.tradeReadiness || {},
  };
}

export async function upsertBusinessToSupabaseWithResult(
  b: BusinessListing
): Promise<{ ok: boolean; error?: string }> {
  const client = await getSupabase();
  if (!client) {
    return { ok: false, error: 'Cloud service is not configured.' };
  }

  try {
    const { data: sessionData } = await client.auth.getSession();
    const sessionUser = sessionData?.session?.user || null;
    const authUserId = sessionUser?.id || (await getCurrentAuthUserId(client));
    if (!authUserId) {
      return { ok: false, error: 'Active authenticated account session is required for cloud publishing.' };
    }
    if (sessionUser && !isUserEmailVerified(sessionUser)) {
      return { ok: false, error: 'Please verify your email address before publishing a business listing.' };
    }

    const editableFields = businessToPayload(b);
    const { data: existingRow } = await client
      .from('businesses')
      .select('id')
      .eq('id', b.id)
      .maybeSingle();

    let writeError: any = null;
    if (existingRow) {
      const { error } = await client.from('businesses').update(editableFields).eq('id', b.id);
      writeError = error;
    } else {
      const { error } = await client.from('businesses').insert({
        id: b.id,
        owner_id: authUserId,
        ...editableFields,
      });
      writeError = error;
    }

    if (writeError) {
      console.warn('[Supabase] saveBusiness error:', writeError);
      return { ok: false, error: writeError.message || 'Cloud database rejected the listing.' };
    }

    // Also sync products into the normalized products table and remove deleted SKUs
    const currentProducts = Array.isArray(b.products) ? b.products : [];
    const currentProductIds = new Set(currentProducts.map((p) => p.id));

    const { data: existingRows } = await client
      .from('products')
      .select('id')
      .eq('business_id', b.id);

    if (Array.isArray(existingRows) && existingRows.length > 0) {
      const staleIds = existingRows.map((r: any) => r.id).filter((id: string) => !currentProductIds.has(id));
      if (staleIds.length > 0) {
        await client.from('products').delete().eq('business_id', b.id).in('id', staleIds);
      }
    }

    for (const prod of currentProducts) {
      await client.from('products').upsert({
        id: prod.id,
        business_id: b.id,
        name: prod.name,
        name_pt: prod.namePt,
        name_fr: prod.nameFr,
        name_sw: prod.nameSw,
        name_ar: prod.nameAr,
        category: prod.category,
        description: prod.description,
        unit_price_usd: prod.unitPriceUSD,
        moq: prod.moq,
        lead_time_days: prod.leadTimeDays,
        specifications: prod.specifications || [],
        image_url: prod.imageUrl,
        is_active: true,
      }, { onConflict: 'id' });
    }

    return { ok: true };
  } catch (e: any) {
    console.warn('[Supabase] upsertBusinessToSupabase exception:', e);
    return { ok: false, error: e?.message || 'Unexpected network error during cloud sync.' };
  }
}

export async function upsertBusinessToSupabase(b: BusinessListing): Promise<boolean> {
  const res = await upsertBusinessToSupabaseWithResult(b);
  return res.ok;
}

export async function deleteBusinessFromSupabase(businessId: string): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;
  try {
    const { error } = await client.from('businesses').delete().eq('id', businessId);
    return !error;
  } catch {
    return false;
  }
}

export async function upsertRFQToSupabase(rfq: SourcingRequest): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const authUserId = await getCurrentAuthUserId(client);
    const payload: Record<string, any> = {
      id: rfq.id,
      title: rfq.title,
      title_pt: rfq.titlePt,
      title_fr: rfq.titleFr,
      title_sw: rfq.titleSw,
      title_ar: rfq.titleAr,
      buyer_name: rfq.buyerName,
      buyer_company: rfq.buyerCompany,
      buyer_country: rfq.buyerCountry,
      buyer_country_code: rfq.buyerCountryCode,
      target_destination: rfq.targetDestination,
      category: rfq.category,
      quantity_needed: rfq.quantityNeeded,
      target_budget_usd: rfq.targetBudgetUSD,
      required_certifications: rfq.requiredCertifications || [],
      preferred_incoterm: rfq.preferredIncoterm,
      deadline_date: rfq.deadlineDate,
      description: rfq.description,
      status: rfq.status || 'open',
      whatsapp_contact: rfq.whatsappContact,
    };
    if (authUserId) {
      payload.buyer_id = authUserId;
    }
    const { error } = await client.from('sourcing_requests').upsert(payload, { onConflict: 'id' });
    return !error;
  } catch (e) {
    console.warn('[Supabase] upsertRFQ error:', e);
    return false;
  }
}

export async function deleteRFQFromSupabase(rfqId: string): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;
  try {
    const { error } = await client.from('sourcing_requests').delete().eq('id', rfqId);
    return !error;
  } catch {
    return false;
  }
}

export async function upsertQuotationToSupabase(quote: SupplierQuotation): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const authUserId = await getCurrentAuthUserId(client);
    const payload: Record<string, any> = {
      id: quote.id,
      rfq_id: quote.rfqId,
      supplier_id: quote.supplierId,
      supplier_name: quote.supplierName,
      supplier_country: quote.supplierCountry,
      unit_price_usd: quote.unitPriceUSD,
      total_price_usd: quote.totalPriceUSD,
      moq: quote.moq,
      lead_time_days: quote.leadTimeDays,
      incoterm: quote.incoterm,
      payment_terms: quote.paymentTerms,
      afcfta_tariff_eligible: quote.afcftaTariffEligible,
      notes: quote.notes,
      status: 'submitted',
    };
    if (authUserId) {
      payload.supplier_user_id = authUserId;
    }
    const { error } = await client.from('quotations').upsert(payload, { onConflict: 'id' });
    return !error;
  } catch (e) {
    console.warn('[Supabase] upsertQuotation error:', e);
    return false;
  }
}

export async function deleteQuotationFromSupabase(quoteId: string): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;
  try {
    const { error } = await client.from('quotations').delete().eq('id', quoteId);
    return !error;
  } catch {
    return false;
  }
}

export async function upsertPlatformUserToSupabase(u: PlatformUserAccount): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const authUserId = await getCurrentAuthUserId(client);
    if (!authUserId) return false;

    const { data: existingOwn } = await client
      .from('platform_users')
      .select('id')
      .eq('auth_user_id', authUserId)
      .maybeSingle();

    if (existingOwn) {
      const { error } = await client
        .from('platform_users')
        .update({
          name: u.name,
          phone: u.phone,
          country: u.country,
          country_code: u.countryCode,
          organization_name: u.organizationName,
          business_id: u.businessId,
          notes: u.notes,
          last_login_at: u.lastLoginAt || new Date().toISOString(),
        })
        .eq('auth_user_id', authUserId);
      return !error;
    }

    const payload: Record<string, any> = {
      id: authUserId,
      auth_user_id: authUserId,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.role === 'super_admin' ? 'merchant' : u.role,
      status: 'active',
      country: u.country,
      country_code: u.countryCode,
      organization_name: u.organizationName,
      business_id: u.businessId,
      notes: u.notes,
      last_login_at: u.lastLoginAt || new Date().toISOString(),
    };
    const { error } = await client.from('platform_users').insert(payload);
    return !error;
  } catch (e) {
    console.warn('[Supabase] upsertPlatformUser error:', e);
    return false;
  }
}

export async function deletePlatformUserFromSupabase(userId: string): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;
  try {
    const { error } = await client.from('platform_users').delete().eq('id', userId);
    return !error;
  } catch {
    return false;
  }
}

export async function insertReviewToSupabase(businessId: string, review: BusinessReview): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const authUserId = await getCurrentAuthUserId(client);
    const payload: Record<string, any> = {
      id: review.id,
      business_id: businessId,
      author_name: review.authorName,
      author_company: review.authorCompany,
      author_role: review.authorRole,
      rating: review.rating,
      comment: review.comment,
      verified_transaction: false,
      status: 'published',
    };
    if (authUserId) {
      payload.user_id = authUserId;
    }
    const { error } = await client.from('business_reviews').insert(payload);
    return !error;
  } catch (e) {
    console.warn('[Supabase] insertReview error:', e);
    return false;
  }
}

export async function insertReportToSupabase(report: SuspiciousListingReport): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const authUserId = await getCurrentAuthUserId(client);
    const payload: Record<string, any> = {
      id: report.id,
      business_id: report.businessId || null,
      business_name: report.businessName,
      reason: report.reason,
      description: report.description,
      reporter_contact: report.reporterContact,
      status: report.status || 'investigating',
    };
    if (authUserId) {
      payload.reporter_id = authUserId;
    }
    const { error } = await client.from('suspicious_reports').insert(payload);
    return !error;
  } catch (e) {
    console.warn('[Supabase] insertReport error:', e);
    return false;
  }
}

export async function updateReportInSupabase(report: SuspiciousListingReport): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;

  try {
    const { error } = await client
      .from('suspicious_reports')
      .upsert(
        {
          id: report.id,
          business_id: report.businessId || null,
          business_name: report.businessName,
          reason: report.reason,
          description: report.description,
          reporter_contact: report.reporterContact,
          status: report.status,
        },
        { onConflict: 'id' }
      );
    return !error;
  } catch (e) {
    console.warn('[Supabase] updateReport error:', e);
    return false;
  }
}

export async function deleteReportFromSupabase(reportId: string): Promise<boolean> {
  const client = await getSupabase();
  if (!client) return false;
  try {
    const { error } = await client.from('suspicious_reports').delete().eq('id', reportId);
    return !error;
  } catch {
    return false;
  }
}

export async function insertTradeActivityToSupabase(activity: TradeActivityItem): Promise<boolean> {
  try {
    const headers = await getAuthHeaders();
    const res = await fetch('/api/activities', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ activity }),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    return Boolean(data?.ok);
  } catch (e) {
    console.warn('[Activity] Server insert error:', e);
    return false;
  }
}

/**
 * Legacy anon sync stub removed for security; Admin directory sync now runs via
 * POST /api/admin/sync-businesses with Super Admin Bearer token and service_role.
 */
export async function syncBusinessesToSupabase(
  businesses: BusinessListing[],
  adminToken?: string
): Promise<{ ok: boolean; error?: string; syncedCount?: number }> {
  if (!adminToken) {
    return { ok: false, error: 'Super Admin authentication token required to sync directory.' };
  }
  try {
    const res = await fetch('/api/admin/sync-businesses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ businesses }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      return { ok: false, error: data?.error || 'Database sync failed.' };
    }
    return { ok: true, syncedCount: data.syncedCount };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error syncing directory.' };
  }
}


