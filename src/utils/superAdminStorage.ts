import { BusinessListing, PlatformUserAccount, SuspiciousListingReport } from '../types';

const USERS_STORAGE_KEY = 'afritrade_platform_users_v2';
const REPORTS_STORAGE_KEY = 'afritrade_reports_v2';

export function generateRandomPin(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const maxByte = 256 - (256 % chars.length);
  const buf = new Uint8Array(16);
  let code = '';
  while (code.length < 6) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && code.length < 6; i++) {
      if (buf[i] < maxByte) {
        code += chars.charAt(buf[i] % chars.length);
      }
    }
  }
  return `AFR-${code}`;
}

export function generateEntityId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${Date.now().toString(36)}-${hex}`;
}

export function loadPlatformUsers(businesses: BusinessListing[]): PlatformUserAccount[] {
  let storedUsers: PlatformUserAccount[] = [];
  try {
    const raw = localStorage.getItem(USERS_STORAGE_KEY);
    if (raw) {
      storedUsers = JSON.parse(raw);
    }
  } catch (e) {
    console.warn('Failed to parse stored platform users:', e);
  }

  // Ensure default super admin profile record exists (passkey is managed server-side)
  const hasSuperAdmin = storedUsers.some((u) => u.role === 'super_admin');
  if (!hasSuperAdmin) {
    const defaultSuperAdmin: PlatformUserAccount = {
      id: 'usr-admin-master',
      name: 'Pan-African Sovereign Administrator',
      email: 'admin@afritradeos.co.za',
      phone: '+27 11 884 0000',
      role: 'super_admin',
      status: 'active',
      country: 'South Africa',
      countryCode: 'ZA',
      organizationName: 'AfriTrade OS Sovereign Trust Authority',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: new Date().toISOString(),
      notes: 'Master Super Admin authenticated via server governance passcode.',
    };
    storedUsers.unshift(defaultSuperAdmin);
  }

  // Strip any legacy plaintext securityPin persisted prior to server-side PIN hashing
  storedUsers = (storedUsers as Array<Record<string, any>>).map(
    ({ securityPin: _legacyPin, ...rest }) => rest as PlatformUserAccount
  );

  // Synchronize merchants from listed businesses
  businesses.forEach((biz) => {
    const existingIndex = storedUsers.findIndex(
      (u) => u.businessId === biz.id || (u.organizationName === biz.name && u.role === 'merchant')
    );
    if (existingIndex >= 0) {
      storedUsers[existingIndex] = {
        ...storedUsers[existingIndex],
        organizationName: biz.name,
        country: biz.country,
        countryCode: biz.countryCode,
        phone: biz.whatsappNumber || biz.phone || storedUsers[existingIndex].phone,
        email: biz.email || storedUsers[existingIndex].email,
        verificationTier: biz.verification.tier,
      };
    } else {
      const newMerchantUser: PlatformUserAccount = {
        id: `usr-merch-${biz.id}`,
        name: biz.verification.registeredEntityName || biz.name,
        email: biz.email || 'contact@afritradeos.co.za',
        phone: biz.whatsappNumber || biz.phone || '+244 923 000 000',
        role: 'merchant',
        status: 'active',
        country: biz.country,
        countryCode: biz.countryCode,
        organizationName: biz.name,
        businessId: biz.id,
        verificationTier: biz.verification.tier,
        createdAt: new Date().toISOString(),
        notes: `Registered enterprise in ${biz.city}, ${biz.country}. Official Registrar: ${biz.verification.registrarAuthority}.`,
      };
      storedUsers.push(newMerchantUser);
    }
  });

  try {
    localStorage.setItem(USERS_STORAGE_KEY, JSON.stringify(storedUsers));
  } catch (e) {
    console.warn('Failed to save synchronized users:', e);
  }

  return storedUsers;
}

export function savePlatformUsers(users: PlatformUserAccount[]): void {
  try {
    const sanitized = (users as Array<Record<string, any>>).map(
      ({ securityPin: _pin, ...rest }) => rest
    );
    localStorage.setItem(USERS_STORAGE_KEY, JSON.stringify(sanitized));
  } catch (e) {
    console.warn('Failed to save platform users:', e);
  }
}

export function loadSuspiciousReports(): SuspiciousListingReport[] {
  try {
    const raw = localStorage.getItem(REPORTS_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    console.warn('Failed to parse reports:', e);
  }
  return [];
}

export function saveSuspiciousReports(reports: SuspiciousListingReport[]): void {
  try {
    localStorage.setItem(REPORTS_STORAGE_KEY, JSON.stringify(reports));
  } catch (e) {
    console.warn('Failed to save reports:', e);
  }
}
