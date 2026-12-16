import React, { useState, useEffect, useMemo, useCallback, useRef, Component, ErrorInfo, ReactNode } from 'react';
import {
  BusinessListing,
  SourcingRequest,
  SupplierQuotation,
  LanguageCode,
  CurrencyCode,
  BusinessReview,
  PlatformUserAccount,
  SuspiciousListingReport,
  TradeActivityItem,
} from './types';
import { AISearchBar } from './components/AISearchBar';
import { BusinessCard } from './components/BusinessCard';
import { B2BMarketplace } from './components/B2BMarketplace';
import { SMEStorefrontBuilder } from './components/SMEStorefrontBuilder';
import { ResourceHub } from './components/ResourceHub';
import { TrustHubView } from './components/TrustHubView';
import { SideCenterMenu } from './components/SideCenterMenu';
import { MotionBackground } from './components/MotionBackground';
import { OfflineIndicator } from './components/OfflineIndicator';
import { TRANSLATIONS } from './i18n/translations';
import { saveMarketplaceCache, loadMarketplaceCache } from './utils/offlineDataCache';
import { ALL_AFRICAN_COUNTRIES } from './utils/africanCountries';
import {
  loadPlatformUsers,
  savePlatformUsers,
  loadSuspiciousReports,
  saveSuspiciousReports,
  generateEntityId,
} from './utils/superAdminStorage';
import {
  initRealtimeBroadcast,
  broadcastRealtimeUpdate,
  isSupabaseConfigured,
  ensureSupabaseConfigured,
  isUserEmailVerified,
  subscribeToSupabaseAuth,
  setPendingVerificationEmail,
  signOutSupabase,
  AdminSnapshotData,
  fetchBusinessesResult,
  fetchBusinessByIdFromSupabase,
  fetchRFQsResult,
  fetchRFQByIdFromSupabase,
  fetchQuotationsFromSupabase,
  fetchPlatformUsersFromSupabase,
  fetchReportsFromSupabase,
  fetchReviewsByBusinessFromSupabase,
  fetchTradeActivitiesResult,
  getSupabaseSession,
  getAuthHeaders,
  upsertBusinessToSupabase,
  upsertBusinessToSupabaseWithResult,
  upsertRFQToSupabase,
  upsertQuotationToSupabase,
  upsertPlatformUserToSupabase,
  insertReviewToSupabase,
  insertReportToSupabase,
  insertTradeActivityToSupabase,
} from './utils/supabaseClient';
import { AfricanTradeMap } from './components/AfricanTradeMap';

// Webpages (Transformed from all modals into dedicated full webpages)
import { EnterDirectoryPage } from './pages/EnterDirectoryPage';
import { ListBusinessPage } from './pages/ListBusinessPage';
import { BusinessDetailPage } from './pages/BusinessDetailPage';
import { PostRFQPage } from './pages/PostRFQPage';
import { SubmitQuotePage } from './pages/SubmitQuotePage';
import { CompareQuotesPage } from './pages/CompareQuotesPage';
import { CrossBorderAdvisorPage } from './pages/CrossBorderAdvisorPage';
import { ReportSuspiciousPage } from './pages/ReportSuspiciousPage';
import { ClaimListingPage } from './pages/ClaimListingPage';
import { SuperAdminPortalPage } from './pages/SuperAdminPortalPage';

import {
  ShieldCheck,
  ShieldAlert,
  Building2,
  SlidersHorizontal,
  Globe,
  X,
  Lock,
  LogIn,
  Bookmark,
  PlusCircle,
  LayoutGrid,
  MapPin,
  AlertTriangle,
  Loader2,
} from 'lucide-react';

import { motion, AnimatePresence } from 'motion/react';
import { detectBrowserLanguage, saveLanguagePreference } from './utils/languageDetector';
import { getDefaultReviewsForBusiness } from './utils/trustScore';
import {
  RouteContext,
  getPathForRoute,
  getPageTitle,
  parseAppRoute,
} from './utils/router';

function hasSupabaseAuthCallbackParams(): boolean {
  if (typeof window === 'undefined') return false;
  const searchParams = new URLSearchParams(window.location.search);
  const hash = window.location.hash || '';
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const authKeys = ['code', 'token_hash', 'access_token', 'refresh_token', 'error', 'error_description'];
  if (authKeys.some((k) => searchParams.has(k) || hashParams.has(k))) return true;
  const authType = searchParams.get('type') || hashParams.get('type') || '';
  return ['signup', 'email', 'magiclink', 'recovery', 'invite', 'email_change'].includes(authType);
}

function readSupabaseAuthCallbackError(): string | null {
  if (typeof window === 'undefined') return null;
  const searchParams = new URLSearchParams(window.location.search);
  const hash = window.location.hash || '';
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const rawDesc =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error');
  if (!rawDesc) return null;
  const cleaned = rawDesc.replace(/\+/g, ' ').trim().slice(0, 240);
  if (cleaned.toLowerCase().includes('expired') || cleaned.toLowerCase().includes('invalid')) {
    return 'That verification link is invalid or has expired. Enter your email to request a fresh link.';
  }
  return cleaned;
}

interface RouteErrorBoundaryProps {
  onResetToDirectory: () => void;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  constructor(props: RouteErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('[RouteErrorBoundary] Recovered from view error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="max-w-lg mx-auto my-12 p-8 bg-neutral-950 rounded-3xl text-center space-y-4 border border-neutral-900">
          <Building2 className="w-10 h-10 text-neutral-400 mx-auto" />
          <h2 className="text-base font-bold text-white">Page View Interrupted</h2>
          <p className="text-xs text-neutral-400">
            We could not render this view cleanly after reload. You can retry or return to the verified directory.
          </p>
          <div className="flex items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false })}
              className="px-4 py-2.5 rounded-xl bg-neutral-900 hover:bg-neutral-800 text-white text-xs font-semibold cursor-pointer"
            >
              Retry View
            </button>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onResetToDirectory();
              }}
              className="px-5 py-2.5 rounded-xl bg-white hover:bg-neutral-200 text-black text-xs font-bold cursor-pointer"
            >
              Return to Directory
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  // Localization & Preferences with Browser Auto-Detection
  const [detectionNotice, setDetectionNotice] = useState<{
    shown: boolean;
    lang: LanguageCode;
    locale: string;
  } | null>(null);

  const [currentLang, setCurrentLang] = useState<LanguageCode>(() => {
    const res = detectBrowserLanguage();
    return res.detectedLang;
  });

  useEffect(() => {
    const res = detectBrowserLanguage();
    if (res.isAutoDetected) {
      setDetectionNotice({
        shown: true,
        lang: res.detectedLang,
        locale: res.matchedLocale,
      });
      const timer = setTimeout(() => {
        setDetectionNotice((prev) => (prev ? { ...prev, shown: false } : null));
      }, 7000);
      return () => clearTimeout(timer);
    }
  }, []);

  const handleSelectLang = (newLang: LanguageCode) => {
    setCurrentLang(newLang);
    saveLanguagePreference(newLang);
    setDetectionNotice(null);
  };

  const t = TRANSLATIONS[currentLang] || TRANSLATIONS.en;

  useEffect(() => {
    document.documentElement.lang = currentLang;
    document.documentElement.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
  }, [currentLang]);

  const [currentCurrency, setCurrentCurrency] = useState<CurrencyCode>('USD');
  const [lowDataMode, setLowDataMode] = useState<boolean>(false);

  // Google Maps Demo Key Quota Exceeded State
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState<boolean>(false);
  useEffect(() => {
    const handler = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handler);
    return () => window.removeEventListener('gmp-quota-exceeded', handler);
  }, []);

  // Directory Display Mode ('grid' | 'map')
  const [directoryViewMode, setDirectoryViewMode] = useState<'grid' | 'map'>('grid');

  // Parse initial URL route for direct redirect links & deep-linking
  const initialRoute = useMemo<RouteContext>(() => {
    if (typeof window === 'undefined') {
      return parseAppRoute('/');
    }
    return parseAppRoute(window.location.pathname, window.location.search);
  }, []);

  // Data Collections with Offline Storage & Synchronization (clean, no mock data)
  const [businesses, setBusinesses] = useState<BusinessListing[]>(() => {
    return loadMarketplaceCache().businesses;
  });

  const [sourcingRequests, setSourcingRequests] = useState<SourcingRequest[]>(() => {
    return loadMarketplaceCache().sourcingRequests;
  });

  const [quotations, setQuotations] = useState<SupplierQuotation[]>(() => {
    return loadMarketplaceCache().quotations;
  });

  // Webpage Navigation State synchronized with Browser History
  const [activeTab, setActiveTab] = useState<string>(initialRoute.tab);
  const [routeBusinessId, setRouteBusinessId] = useState<string | undefined>(initialRoute.businessId);
  const [routeRfqId, setRouteRfqId] = useState<string | undefined>(initialRoute.rfqId);
  const [postAuthRoute, setPostAuthRoute] = useState<RouteContext | null>(null);
  const [isHydratingCloud, setIsHydratingCloud] = useState<boolean>(true);
  const [isFetchingDeepLink, setIsFetchingDeepLink] = useState<boolean>(false);

  // Dedicated webpage context state (hydrated immediately from cache when deep-linked)
  const [selectedBusiness, setSelectedBusiness] = useState<BusinessListing | null>(() => {
    if (initialRoute.tab === 'business-detail' && initialRoute.businessId) {
      return loadMarketplaceCache().businesses.find((b) => b.id === initialRoute.businessId) || null;
    }
    return null;
  });
  const [activeRFQForQuote, setActiveRFQForQuote] = useState<SourcingRequest | null>(() => {
    if (initialRoute.tab === 'submit-quote' && initialRoute.rfqId) {
      return loadMarketplaceCache().sourcingRequests.find((r) => r.id === initialRoute.rfqId) || null;
    }
    return null;
  });
  const [activeRFQForCompare, setActiveRFQForCompare] = useState<SourcingRequest | null>(() => {
    if (initialRoute.tab === 'compare-quotes' && initialRoute.rfqId) {
      return loadMarketplaceCache().sourcingRequests.find((r) => r.id === initialRoute.rfqId) || null;
    }
    return null;
  });
  const [targetBusinessForAction, setTargetBusinessForAction] = useState<BusinessListing | null>(() => {
    if (
      (initialRoute.tab === 'report-suspicious' || initialRoute.tab === 'claim-business') &&
      initialRoute.businessId
    ) {
      return loadMarketplaceCache().businesses.find((b) => b.id === initialRoute.businessId) || null;
    }
    return null;
  });

  // Authenticated user session
  const [currentUser, setCurrentUser] = useState<{
    role: 'merchant' | 'buyer';
    business?: BusinessListing;
    name?: string;
  } | null>(() => {
    try {
      const saved = localStorage.getItem('afritrade_auth_session');
      if (!saved) return null;
      const parsed = JSON.parse(saved);
      if (parsed?.business && typeof parsed.business === 'object' && 'securityPin' in parsed.business) {
        const { securityPin: _legacyPin, ...cleanBiz } = parsed.business;
        parsed.business = cleanBiz;
      }
      return parsed;
    } catch {
      return null;
    }
  });

  // Super Admin Governance State (Users Access & Dispute Reports)
  const [platformUsers, setPlatformUsers] = useState<PlatformUserAccount[]>(() => {
    return loadPlatformUsers(loadMarketplaceCache().businesses);
  });

  const [suspiciousReports, setSuspiciousReports] = useState<SuspiciousListingReport[]>(() => {
    return loadSuspiciousReports();
  });

  const [tradeActivities, setTradeActivities] = useState<TradeActivityItem[]>(() => {
    try {
      const saved = localStorage.getItem('afritrade_trade_activities');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    savePlatformUsers(platformUsers);
  }, [platformUsers]);

  useEffect(() => {
    saveSuspiciousReports(suspiciousReports);
  }, [suspiciousReports]);

  useEffect(() => {
    try {
      localStorage.setItem('afritrade_trade_activities', JSON.stringify(tradeActivities));
    } catch (e) {
      console.warn('Storage sync error:', e);
    }
  }, [tradeActivities]);

  // Automatically persist all collections into offline PWA storage
  useEffect(() => {
    saveMarketplaceCache(businesses, sourcingRequests, quotations);
  }, [businesses, sourcingRequests, quotations]);

  // Track unsynced local drafts so authoritative hydration keeps them
  const pendingCloudBusinessIdsRef = useRef<Set<string>>(new Set());
  const isAdminSessionActiveRef = useRef<boolean>(false);
  const realtimeSyncDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [realtimeSyncTick, setRealtimeSyncTick] = useState<number>(0);
  const businessesRef = useRef<BusinessListing[]>(businesses);
  businessesRef.current = businesses;

  const startedWithAuthCallbackRef = useRef<boolean>(hasSupabaseAuthCallbackParams());
  const [authCallbackError, setAuthCallbackError] = useState<string | null>(() => readSupabaseAuthCallbackError());
  const [emailJustVerified, setEmailJustVerified] = useState<boolean>(false);

  const recordTradeActivity = useCallback(
    (entry: Omit<TradeActivityItem, 'id' | 'timestamp'>) => {
      const activity: TradeActivityItem = {
        ...entry,
        id: generateEntityId('act'),
        timestamp: new Date().toISOString().split('T')[0],
      };
      setTradeActivities((prev) => [activity, ...prev].slice(0, 50));
      insertTradeActivityToSupabase(activity)
        .then((ok) => {
          if (ok) {
            void broadcastRealtimeUpdate('ACTIVITY_LOGGED', { id: activity.id });
          }
        })
        .catch(console.warn);
    },
    []
  );

  // Hydrate collections from Supabase PostgreSQL authoritatively (removing admin-deleted items on all clients)
  const hydrateFromSupabase = useCallback(async () => {
    try {
      if (isAdminSessionActiveRef.current) {
        return;
      }
      const [
        remoteBizRes,
        remoteRFQsRes,
        remoteQuotes,
        remoteUsers,
        remoteReports,
        remoteReviewsByBiz,
        remoteActivitiesRes,
      ] = await Promise.all([
        fetchBusinessesResult(),
        fetchRFQsResult(),
        fetchQuotationsFromSupabase(),
        fetchPlatformUsersFromSupabase(),
        fetchReportsFromSupabase(),
        fetchReviewsByBusinessFromSupabase(),
        fetchTradeActivitiesResult(),
      ]);

      if (isAdminSessionActiveRef.current) {
        return;
      }

      if (remoteBizRes.ok) {
        const remoteIds = new Set(remoteBizRes.data.map((rb) => rb.id));
        remoteIds.forEach((id) => pendingCloudBusinessIdsRef.current.delete(id));

        setBusinesses((localBiz) => {
          const pendingLocal = localBiz.filter(
            (b) => pendingCloudBusinessIdsRef.current.has(b.id) && !remoteIds.has(b.id)
          );
          const hydratedRemote = remoteBizRes.data.map((rb) => ({
            ...rb,
            reviews: remoteReviewsByBiz[rb.id] || [],
          }));
          return [...pendingLocal, ...hydratedRemote];
        });

        setSelectedBusiness((prev) => {
          if (!prev) return null;
          if (pendingCloudBusinessIdsRef.current.has(prev.id)) return prev;
          const fresh = remoteBizRes.data.find((rb) => rb.id === prev.id);
          if (!fresh) return null;
          return { ...fresh, reviews: remoteReviewsByBiz[fresh.id] || [] };
        });

        setCurrentUser((prev) => {
          if (!prev?.business) return prev;
          const fresh = remoteBizRes.data.find((rb) => rb.id === prev.business?.id);
          if (!fresh) return prev;
          return { ...prev, business: { ...fresh, reviews: remoteReviewsByBiz[fresh.id] || [] } };
        });
      }

      if (remoteRFQsRes.ok) {
        setSourcingRequests(remoteRFQsRes.data);
      }

      if (remoteQuotes.length > 0) {
        setQuotations(remoteQuotes);
      }

      if (remoteUsers.length > 0) {
        setPlatformUsers(remoteUsers);
      }

      if (remoteReports.length > 0) {
        setSuspiciousReports(remoteReports);
      }

      if (remoteActivitiesRes.ok) {
        setTradeActivities(remoteActivitiesRes.data.slice(0, 50));
      }
    } catch (e) {
      console.debug('[Supabase Load Error]', e);
    } finally {
      setIsHydratingCloud(false);
    }
  }, []);

  // Apply authoritative Super Admin server-side snapshot silently (no re-broadcast)
  const handleApplyAdminSnapshot = useCallback((snap: AdminSnapshotData) => {
    if (snap.businesses !== null) {
      setBusinesses(snap.businesses);
      setSelectedBusiness((prev) => {
        if (!prev) return null;
        return snap.businesses?.find((b) => b.id === prev.id) || null;
      });
    }
    if (snap.sourcingRequests !== null) {
      setSourcingRequests(snap.sourcingRequests);
    }
    if (snap.quotations !== null) {
      setQuotations(snap.quotations);
    }
    if (snap.users !== null) {
      setPlatformUsers(snap.users);
    }
    if (snap.reports !== null) {
      setSuspiciousReports(snap.reports);
    }
    if (snap.activities !== null) {
      setTradeActivities(snap.activities.slice(0, 50));
    }
  }, []);

  // Realtime Supabase listener: treat incoming signals purely as triggers to re-fetch authoritative state
  const [, setSupabaseRealtimeConnected] = useState<boolean>(false);

  const scheduleAuthoritativeSync = useCallback(() => {
    if (realtimeSyncDebounceRef.current) {
      clearTimeout(realtimeSyncDebounceRef.current);
    }
    realtimeSyncDebounceRef.current = setTimeout(() => {
      realtimeSyncDebounceRef.current = null;
      if (!isAdminSessionActiveRef.current) {
        void hydrateFromSupabase();
      }
      setRealtimeSyncTick((tick) => tick + 1);
    }, 400);
  }, [hydrateFromSupabase]);

  useEffect(() => {
    let cleanup: (() => void) | null = null;
    initRealtimeBroadcast(
      () => {
        scheduleAuthoritativeSync();
      },
      () => {
        scheduleAuthoritativeSync();
      }
    ).then((unsub) => {
      cleanup = unsub;
      setSupabaseRealtimeConnected(true);
    });

    return () => {
      if (realtimeSyncDebounceRef.current) {
        clearTimeout(realtimeSyncDebounceRef.current);
        realtimeSyncDebounceRef.current = null;
      }
      if (cleanup) cleanup();
    };
  }, [scheduleAuthoritativeSync]);

  // Initial hydration from Supabase PostgreSQL on mount
  useEffect(() => {
    hydrateFromSupabase();
  }, [hydrateFromSupabase]);

  // Listen to Supabase Auth (including email verification redirect callbacks) and clean URL params once processed
  useEffect(() => {
    let active = true;
    let unsub: (() => void) | null = null;
    let cleanupTimer: ReturnType<typeof setTimeout> | null = null;

    const stripAuthParamsFromUrl = () => {
      if (typeof window === 'undefined' || !hasSupabaseAuthCallbackParams()) return;
      const parsed = parseAppRoute(window.location.pathname, '');
      window.history.replaceState(
        window.history.state || { tab: parsed.tab, businessId: parsed.businessId, rfqId: parsed.rfqId },
        '',
        parsed.canonicalPath
      );
    };

    const applyVerifiedUserSession = (
      email: string,
      meta: Record<string, any> | undefined,
      fromCallback: boolean
    ) => {
      if (!active) return;
      setPendingVerificationEmail(null);
      setAuthCallbackError(null);
      if (fromCallback) {
        setEmailJustVerified(true);
      }
      setCurrentUser((prev) => {
        if (prev?.business && prev.business.email?.toLowerCase() === email.toLowerCase()) {
          return prev;
        }
        const resolvedRole: 'merchant' | 'buyer' = meta?.role === 'buyer' ? 'buyer' : 'merchant';
        const matchedBiz =
          resolvedRole === 'merchant'
            ? businessesRef.current.find((b) => b.email?.toLowerCase() === email.toLowerCase())
            : undefined;
        const displayName =
          matchedBiz?.name ||
          (typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : email.split('@')[0]);
        if (prev && prev.role === resolvedRole && prev.name === displayName && !matchedBiz) {
          return prev;
        }
        const nextSession = { role: resolvedRole, business: matchedBiz, name: displayName };
        try {
          localStorage.setItem('afritrade_auth_session', JSON.stringify(nextSession));
        } catch {
          // Ignore storage errors
        }
        return nextSession;
      });
      stripAuthParamsFromUrl();
    };

    subscribeToSupabaseAuth((event, session) => {
      if (!active) return;
      if (event === 'SIGNED_OUT') {
        setEmailJustVerified(false);
        setCurrentUser(null);
        try {
          localStorage.removeItem('afritrade_auth_session');
        } catch {
          // Ignore storage errors
        }
        return;
      }
      if ((event === 'SIGNED_IN' || event === 'USER_UPDATED') && session?.user?.email) {
        if (isUserEmailVerified(session.user)) {
          const fromCallback = startedWithAuthCallbackRef.current;
          startedWithAuthCallbackRef.current = false;
          applyVerifiedUserSession(session.user.email, session.user.user_metadata, fromCallback);
        }
      }
    }).then((fn) => {
      if (!active) {
        fn();
        return;
      }
      unsub = fn;
    });

    // If an auth callback URL carried params, check once initialized and clear stale/error params
    if (startedWithAuthCallbackRef.current) {
      getSupabaseSession().then(({ user, session }) => {
        if (!active) return;
        if (session && user?.email && isUserEmailVerified(user)) {
          startedWithAuthCallbackRef.current = false;
          applyVerifiedUserSession(user.email, user.user_metadata, true);
        } else if (readSupabaseAuthCallbackError()) {
          startedWithAuthCallbackRef.current = false;
          cleanupTimer = setTimeout(stripAuthParamsFromUrl, 150);
        } else {
          cleanupTimer = setTimeout(() => {
            if (active && hasSupabaseAuthCallbackParams()) {
              stripAuthParamsFromUrl();
            }
          }, 2500);
        }
      });
    }

    return () => {
      active = false;
      if (cleanupTimer) clearTimeout(cleanupTimer);
      if (unsub) unsub();
    };
  }, []);

  // Unified client-side navigation helper with Browser History API synchronization
  const navigateToPage = useCallback(
    (
      tab: string,
      options?: {
        business?: BusinessListing | null;
        rfq?: SourcingRequest | null;
        businessId?: string;
        rfqId?: string;
        replace?: boolean;
        skipScroll?: boolean;
        postAuthTarget?: RouteContext | null;
      }
    ) => {
      const resolvedBizId =
        options?.business?.id ??
        options?.businessId ??
        (tab === 'business-detail'
          ? selectedBusiness?.id
          : tab === 'report-suspicious' || tab === 'claim-business'
          ? targetBusinessForAction?.id || selectedBusiness?.id
          : undefined);

      const resolvedRfqId =
        options?.rfq?.id ??
        options?.rfqId ??
        (tab === 'compare-quotes'
          ? activeRFQForCompare?.id
          : tab === 'submit-quote'
          ? activeRFQForQuote?.id
          : undefined);

      if (options?.business) {
        if (tab === 'business-detail') {
          setSelectedBusiness(options.business);
        } else if (tab === 'report-suspicious' || tab === 'claim-business') {
          setTargetBusinessForAction(options.business);
        }
      }
      if (options?.rfq) {
        if (tab === 'compare-quotes') {
          setActiveRFQForCompare(options.rfq);
        } else if (tab === 'submit-quote') {
          setActiveRFQForQuote(options.rfq);
        }
      }

      if (options?.postAuthTarget !== undefined) {
        setPostAuthRoute(options.postAuthTarget);
      } else if (tab !== 'enter-directory') {
        setPostAuthRoute(null);
      }

      setActiveTab(tab);
      setRouteBusinessId(resolvedBizId);
      setRouteRfqId(resolvedRfqId);

      const nextPath = getPathForRoute(tab, {
        businessId: resolvedBizId,
        rfqId: resolvedRfqId,
      });

      if (typeof window !== 'undefined') {
        const currentFull = `${window.location.pathname}${window.location.search}`;
        if (currentFull !== nextPath) {
          const historyState = {
            tab,
            businessId: resolvedBizId,
            rfqId: resolvedRfqId,
          };
          if (options?.replace) {
            window.history.replaceState(historyState, '', nextPath);
          } else {
            window.history.pushState(historyState, '', nextPath);
          }
        }
      }

      if (!options?.skipScroll && typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    },
    [selectedBusiness, targetBusinessForAction, activeRFQForCompare, activeRFQForQuote]
  );

  // Sync initial canonical URL & handle browser Back/Forward buttons (popstate)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = {
      tab: initialRoute.tab,
      businessId: initialRoute.businessId,
      rfqId: initialRoute.rfqId,
    };
    const preserveAuthParams = hasSupabaseAuthCallbackParams();
    const targetUrl = preserveAuthParams
      ? `${initialRoute.canonicalPath}${window.location.search}${window.location.hash}`
      : initialRoute.canonicalPath;
    if (currentFull !== targetUrl || !window.history.state) {
      window.history.replaceState(initialState, '', targetUrl);
    }

    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as { tab?: string; businessId?: string; rfqId?: string } | null;
      const parsed = parseAppRoute(window.location.pathname, window.location.search);
      const nextTab = state?.tab || parsed.tab;
      const nextBizId = state?.businessId ?? parsed.businessId;
      const nextRfqId = state?.rfqId ?? parsed.rfqId;

      setActiveTab(nextTab);
      setRouteBusinessId(nextBizId);
      setRouteRfqId(nextRfqId);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [initialRoute]);

  // Restore active Supabase Auth session on reload if local session cache is missing
  useEffect(() => {
    let active = true;
    if (currentUser) return;

    getSupabaseSession().then(({ user, session }) => {
      if (!active || !session || !user) return;
      const meta = (user.user_metadata || {}) as Record<string, any>;
      const userEmail = (user.email || '').toLowerCase();
      const matchedBiz = businesses.find((b) => b.email?.toLowerCase() === userEmail);
      const role: 'merchant' | 'buyer' =
        meta.role === 'merchant' || matchedBiz ? 'merchant' : 'buyer';
      const restoredSession = {
        role,
        business: matchedBiz,
        name: meta.name || meta.organization || user.email?.split('@')[0],
      };
      setCurrentUser(restoredSession);
      try {
        localStorage.setItem('afritrade_auth_session', JSON.stringify(restoredSession));
      } catch {
        // Ignore storage errors
      }
    });

    return () => {
      active = false;
    };
  }, [currentUser, businesses]);

  // Keep deep-linked entities synchronized across Supabase hydration, point-fetches, and popstate navigation
  useEffect(() => {
    let active = true;

    if (routeBusinessId) {
      const matchedBiz = businesses.find((b) => b.id === routeBusinessId);
      if (matchedBiz) {
        if (activeTab === 'business-detail' && selectedBusiness?.id !== matchedBiz.id) {
          setSelectedBusiness(matchedBiz);
        }
        if (
          (activeTab === 'report-suspicious' || activeTab === 'claim-business') &&
          targetBusinessForAction?.id !== matchedBiz.id
        ) {
          setTargetBusinessForAction(matchedBiz);
        }
      } else {
        setIsFetchingDeepLink(true);
        fetchBusinessByIdFromSupabase(routeBusinessId)
          .then((fetchedBiz) => {
            if (!active || !fetchedBiz) return;
            setBusinesses((prev) =>
              prev.some((b) => b.id === fetchedBiz.id) ? prev : [fetchedBiz, ...prev]
            );
            if (activeTab === 'business-detail') {
              setSelectedBusiness(fetchedBiz);
            }
            if (activeTab === 'report-suspicious' || activeTab === 'claim-business') {
              setTargetBusinessForAction(fetchedBiz);
            }
          })
          .finally(() => {
            if (active) setIsFetchingDeepLink(false);
          });
      }
    }

    if (routeRfqId) {
      const matchedRfq = sourcingRequests.find((r) => r.id === routeRfqId);
      if (matchedRfq) {
        if (activeTab === 'compare-quotes' && activeRFQForCompare?.id !== matchedRfq.id) {
          setActiveRFQForCompare(matchedRfq);
        }
        if (activeTab === 'submit-quote' && activeRFQForQuote?.id !== matchedRfq.id) {
          setActiveRFQForQuote(matchedRfq);
        }
      } else {
        setIsFetchingDeepLink(true);
        fetchRFQByIdFromSupabase(routeRfqId)
          .then((fetchedRfq) => {
            if (!active || !fetchedRfq) return;
            setSourcingRequests((prev) =>
              prev.some((r) => r.id === fetchedRfq.id) ? prev : [fetchedRfq, ...prev]
            );
            if (activeTab === 'compare-quotes') {
              setActiveRFQForCompare(fetchedRfq);
            }
            if (activeTab === 'submit-quote') {
              setActiveRFQForQuote(fetchedRfq);
            }
          })
          .finally(() => {
            if (active) setIsFetchingDeepLink(false);
          });
      }
    }

    return () => {
      active = false;
    };
  }, [
    activeTab,
    routeBusinessId,
    routeRfqId,
    businesses,
    sourcingRequests,
    selectedBusiness?.id,
    targetBusinessForAction?.id,
    activeRFQForCompare?.id,
    activeRFQForQuote?.id,
  ]);

  // Keep document title synchronized so browser history dropdowns show descriptive page names
  useEffect(() => {
    const contextName =
      activeTab === 'business-detail'
        ? selectedBusiness?.name
        : activeTab === 'report-suspicious' || activeTab === 'claim-business'
        ? targetBusinessForAction?.name
        : activeTab === 'compare-quotes'
        ? activeRFQForCompare?.title
        : activeTab === 'submit-quote'
        ? activeRFQForQuote?.title
        : undefined;
    document.title = getPageTitle(activeTab, contextName);
  }, [
    activeTab,
    selectedBusiness?.name,
    targetBusinessForAction?.name,
    activeRFQForCompare?.title,
    activeRFQForQuote?.title,
  ]);

  const currentCanonicalPath = useMemo(
    () =>
      getPathForRoute(activeTab, {
        businessId:
          routeBusinessId ||
          (activeTab === 'business-detail'
            ? selectedBusiness?.id
            : activeTab === 'report-suspicious' || activeTab === 'claim-business'
            ? targetBusinessForAction?.id
            : undefined),
        rfqId:
          routeRfqId ||
          (activeTab === 'compare-quotes'
            ? activeRFQForCompare?.id
            : activeTab === 'submit-quote'
            ? activeRFQForQuote?.id
            : undefined),
      }),
    [
      activeTab,
      routeBusinessId,
      routeRfqId,
      selectedBusiness?.id,
      targetBusinessForAction?.id,
      activeRFQForCompare?.id,
      activeRFQForQuote?.id,
    ]
  );


  // Filters State
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchingAI, setIsSearchingAI] = useState(false);
  const [parsedIntent, setParsedIntent] = useState<any>(null);
  const [afcftaAdvice, setAfcftaAdvice] = useState<string | undefined>(undefined);
  const [aiMatchMap, setAiMatchMap] = useState<Record<string, string>>({});

  const [filterCountry, setFilterCountry] = useState<string>('all');
  const [filterType, setFilterType] = useState<string>('all');
  const [filterVerifiedOnly, setFilterVerifiedOnly] = useState<boolean>(false);
  const [filterAfcftaOnly, setFilterAfcftaOnly] = useState<boolean>(false);

  // Bookmarking System: Authenticated buyers can save favorite suppliers
  const [savedBusinessIds, setSavedBusinessIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('afritrade_saved_suppliers');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const handleToggleBookmark = (businessId: string) => {
    setSavedBusinessIds((prev) => {
      const next = prev.includes(businessId)
        ? prev.filter((id) => id !== businessId)
        : [...prev, businessId];
      try {
        localStorage.setItem('afritrade_saved_suppliers', JSON.stringify(next));
      } catch (e) {
        console.warn('Storage sync error:', e);
      }
      return next;
    });
  };

  // Synchronized Real-Time Reviews Handler (rating/reviewCount maintained server-side by DB trigger)
  const handleAddReview = async (businessId: string, review: BusinessReview) => {
    const cleanReview: BusinessReview = {
      ...review,
      id: review.id || generateEntityId('rev'),
      verifiedTransaction: false,
    };

    if (isSupabaseConfigured()) {
      const saved = await insertReviewToSupabase(businessId, cleanReview);
      if (!saved) {
        console.warn('Review was not persisted (sign in with a Cloud account; owners cannot review their own listing).');
        return;
      }
    }

    const applyReview = (b: BusinessListing): BusinessListing => {
      const existingReviews = b.reviews && b.reviews.length > 0 ? b.reviews : getDefaultReviewsForBusiness(b);
      const newReviews = [cleanReview, ...existingReviews];
      const sum = newReviews.reduce((acc, r) => acc + r.rating, 0);
      return {
        ...b,
        reviews: newReviews,
        rating: Number((sum / newReviews.length).toFixed(1)),
        reviewCount: newReviews.length,
      };
    };

    setBusinesses((prev) => prev.map((b) => (b.id === businessId ? applyReview(b) : b)));
    setSelectedBusiness((prev) => (prev && prev.id === businessId ? applyReview(prev) : prev));

    if (isSupabaseConfigured()) {
      void broadcastRealtimeUpdate('REVIEW_ADDED', { id: businessId });
      if (!isAdminSessionActiveRef.current) {
        void hydrateFromSupabase();
      }
    }
  };

  const savedBusinesses = useMemo(() => {
    return businesses.filter((b) => savedBusinessIds.includes(b.id));
  }, [businesses, savedBusinessIds]);

  // AI Natural Language Search Handler
  const handleAISearch = async (queryText: string) => {
    setSearchQuery(queryText);
    setIsSearchingAI(true);
    navigateToPage('explore', { skipScroll: true });

    const businessSummaries = businesses.map((b) => ({
      id: b.id,
      name: b.name,
      country: b.country,
      city: b.city,
      industry: b.industry,
      products: b.products.map((p) => p.name),
      verificationTier: b.verification.tier,
      certifications: b.verification.independentCertifications,
      countriesServed: b.tradeReadiness.countriesServed,
      afcftaRegistered: b.tradeReadiness.afcftaRegistered,
    }));

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/ai/natural-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          query: queryText,
          language: currentLang,
          businessSummaries,
        }),
      });

      if (res.ok) {
        const data = await res.json();
        setParsedIntent(data.parsedIntent);
        setAfcftaAdvice(data.afcftaAdvice);

        if (Array.isArray(data.matches)) {
          const matchReasons: Record<string, string> = {};
          data.matches.forEach((m: any) => {
            if (m.id && m.reason) {
              matchReasons[m.id] = m.reason;
            }
          });
          setAiMatchMap(matchReasons);
        }
      } else {
        performLocalHeuristicSearch(queryText);
      }
    } catch {
      performLocalHeuristicSearch(queryText);
    } finally {
      setIsSearchingAI(false);
    }
  };

  const performLocalHeuristicSearch = (queryText: string) => {
    const q = queryText.toLowerCase();
    const matchReasons: Record<string, string> = {};

    let detectedProduct = '';
    let detectedCountry = '';
    let detectedExport = '';

    if (q.includes('packag') || q.includes('embalagen') || q.includes('carton') || q.includes('caixa')) {
      detectedProduct = 'Packaging & Containers';
    }
    if (q.includes('angola')) detectedCountry = 'Angola';
    if (q.includes('kenya') || q.includes('quénia')) detectedCountry = 'Kenya';
    if (q.includes('nigeria') || q.includes('nigéria')) detectedCountry = 'Nigeria';
    if (q.includes('namibia') || q.includes('namíbia')) detectedExport = 'Namibia';

    businesses.forEach((b) => {
      const bText = (
        b.name +
        ' ' +
        b.tagline +
        ' ' +
        b.country +
        ' ' +
        b.industry +
        ' ' +
        b.tradeReadiness.countriesServed.join(' ') +
        ' ' +
        b.products.map((p) => p.name).join(' ')
      ).toLowerCase();

      const words = q.split(/\s+/).filter((w) => w.length > 2);
      const matchesAllWords = words.some((w) => bText.includes(w));

      if (matchesAllWords) {
        matchReasons[b.id] = `Verified in ${b.country}. Serves ${b.tradeReadiness.countriesServed.slice(0, 2).join(', ')}.`;
      }
    });

    setParsedIntent({
      productCategory: detectedProduct,
      originCountry: detectedCountry,
      destinationCountry: detectedExport,
      mustBeVerified: true,
      interpretation: `Filtered suppliers with capabilities matching "${queryText}"`,
    });
    setAfcftaAdvice(
      'AfCFTA preferential 0% import duty applies when accompanied by Form B Certificate of Origin.'
    );
    setAiMatchMap(matchReasons);
  };

  const handleClearSearch = () => {
    setSearchQuery('');
    setParsedIntent(null);
    setAfcftaAdvice(undefined);
    setAiMatchMap({});
  };

  // Filtered Businesses
  const displayedBusinesses = useMemo(() => {
    return businesses.filter((b) => {
      if (Object.keys(aiMatchMap).length > 0 && !aiMatchMap[b.id]) {
        return false;
      }

      if (searchQuery && Object.keys(aiMatchMap).length === 0) {
        const text = (
          b.name +
          ' ' +
          b.tagline +
          ' ' +
          b.country +
          ' ' +
          b.industry +
          ' ' +
          b.tradeReadiness.countriesServed.join(' ') +
          ' ' +
          b.products.map((p) => p.name).join(' ')
        ).toLowerCase();

        const words = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
        const matches = words.every((w) => text.includes(w));
        if (!matches) return false;
      }

      if (filterCountry !== 'all' && b.country !== filterCountry) {
        return false;
      }

      if (filterType !== 'all') {
        if (filterType === 'manufacturer' && b.businessType !== 'manufacturer') return false;
        if (filterType === 'agro_processor' && b.businessType !== 'agro_processor') return false;
        if (filterType === 'wholesaler' && b.businessType !== 'wholesaler') return false;
      }

      if (filterVerifiedOnly && b.verification.tier === 'unverified') {
        return false;
      }

      if (filterAfcftaOnly && !b.tradeReadiness.afcftaRegistered) {
        return false;
      }

      return true;
    });
  }, [businesses, searchQuery, aiMatchMap, filterCountry, filterType, filterVerifiedOnly, filterAfcftaOnly]);

  const handleTrackWhatsAppClick = (businessId: string) => {
    setBusinesses((prev) =>
      prev.map((b) => (b.id === businessId ? { ...b, whatsappClicksCount: b.whatsappClicksCount + 1 } : b))
    );
    setSelectedBusiness((prev) =>
      prev?.id === businessId ? { ...prev, whatsappClicksCount: prev.whatsappClicksCount + 1 } : prev
    );
  };

  const handlePostNewRFQ = async (newRfq: Partial<SourcingRequest>) => {
    const fullRFQ: SourcingRequest = {
      id: generateEntityId('rfq'),
      title: newRfq.title || 'Procurement Tender',
      buyerName: newRfq.buyerName || 'Commercial Buyer',
      buyerCompany: newRfq.buyerCompany || 'Commercial Enterprise',
      buyerCountry: newRfq.buyerCountry || 'Angola',
      buyerCountryCode: newRfq.buyerCountryCode || 'AO',
      targetDestination: newRfq.targetDestination || 'Main Port',
      category: newRfq.category || 'Packaging & Containers',
      quantityNeeded: newRfq.quantityNeeded || '1,000 units',
      targetBudgetUSD: newRfq.targetBudgetUSD || 1.0,
      requiredCertifications: newRfq.requiredCertifications || ['Registered Entity'],
      preferredIncoterm: newRfq.preferredIncoterm || 'CIF',
      deadlineDate: newRfq.deadlineDate || '2026-12-31',
      description: newRfq.description || '',
      postedDate: new Date().toISOString().split('T')[0],
      status: 'open',
      whatsappContact: newRfq.whatsappContact || '+244923000000',
      quotationsReceivedCount: 0,
    };

    const saved = !isSupabaseConfigured() || (await upsertRFQToSupabase(fullRFQ));
    if (!saved) {
      console.warn('RFQ was not persisted (authenticated Cloud account required).');
      return;
    }

    setSourcingRequests((prev) => [fullRFQ, ...prev]);
    if (isSupabaseConfigured()) {
      void broadcastRealtimeUpdate('RFQ_POSTED', { id: fullRFQ.id });
    }
    recordTradeActivity({
      type: 'sourcing_posted',
      title: `New B2B Tender: ${fullRFQ.title}`,
      description: `${fullRFQ.buyerCompany} requested ${fullRFQ.quantityNeeded} (${fullRFQ.preferredIncoterm}) to ${fullRFQ.targetDestination}.`,
      country: fullRFQ.buyerCountry,
      countryCode: fullRFQ.buyerCountryCode,
      valueUSD: fullRFQ.targetBudgetUSD > 0 ? fullRFQ.targetBudgetUSD : undefined,
      verifiedBadge: 'Open RFQ',
    });
  };

  const handleSubmitQuotation = async (newQuote: Partial<SupplierQuotation>) => {
    const ownedBiz = currentUser?.role === 'merchant' ? currentUser.business : undefined;
    if (!ownedBiz || newQuote.supplierId !== ownedBiz.id) {
      console.warn('Quotation rejected: supplier must be the signed-in merchant enterprise.');
      return;
    }

    const fullQuote: SupplierQuotation = {
      id: generateEntityId('quote'),
      rfqId: newQuote.rfqId || '',
      supplierId: ownedBiz.id,
      supplierName: ownedBiz.name,
      supplierCountry: ownedBiz.country,
      unitPriceUSD: newQuote.unitPriceUSD || 1.0,
      totalPriceUSD: newQuote.totalPriceUSD || 1000,
      moq: newQuote.moq || '500 units',
      leadTimeDays: newQuote.leadTimeDays || 7,
      incoterm: newQuote.incoterm || 'FOB',
      paymentTerms: newQuote.paymentTerms || 'Trade Escrow',
      afcftaTariffEligible: Boolean(newQuote.afcftaTariffEligible),
      notes: newQuote.notes || '',
      submittedDate: new Date().toISOString().split('T')[0],
    };

    const saved = !isSupabaseConfigured() || (await upsertQuotationToSupabase(fullQuote));
    if (!saved) {
      console.warn('Quotation was not persisted (authenticated merchant Cloud account required).');
      return;
    }

    const targetRfq = sourcingRequests.find((r) => r.id === fullQuote.rfqId) || null;
    setQuotations((prev) => [fullQuote, ...prev]);
    // quotations_received_count is updated server-side by the PostgreSQL sync_quotation_count trigger
    setSourcingRequests((prev) =>
      prev.map((r) =>
        r.id === fullQuote.rfqId ? { ...r, quotationsReceivedCount: (r.quotationsReceivedCount || 0) + 1 } : r
      )
    );
    if (isSupabaseConfigured()) {
      void broadcastRealtimeUpdate('QUOTE_SUBMITTED', { id: fullQuote.id });
    }
    if (targetRfq) {
      recordTradeActivity({
        type: 'trade_match',
        title: `Supplier Bid Submitted: ${fullQuote.supplierName}`,
        description: `Quoted $${fullQuote.unitPriceUSD.toFixed(2)}/unit (${fullQuote.incoterm}) for ${targetRfq.title}.`,
        country: fullQuote.supplierCountry,
        countryCode: targetRfq.buyerCountryCode,
        partnerCountry: targetRfq.buyerCountry,
        valueUSD: fullQuote.totalPriceUSD,
      });
    }
  };

  const handleAddNewBusiness = async (
    newBiz: BusinessListing,
    targetTab?: string
  ): Promise<{ syncedToCloud: boolean; realtimeBroadcasted: boolean; error?: string }> => {
    if (await ensureSupabaseConfigured()) {
      const { user, session } = await getSupabaseSession();
      if (!session || !isUserEmailVerified(user)) {
        return {
          syncedToCloud: false,
          realtimeBroadcasted: false,
          error: 'Please sign up and verify your email address before listing a business.',
        };
      }
    }

    setBusinesses((prev) => [newBiz, ...prev.filter((item) => item.id !== newBiz.id)]);
    setSelectedBusiness(newBiz);
    const sessionData = { role: 'merchant' as const, business: newBiz };
    setCurrentUser(sessionData);

    const newMerchantUser: PlatformUserAccount = {
      id: `usr-merch-${newBiz.id}`,
      name: newBiz.verification.registeredEntityName || newBiz.name,
      email: newBiz.email || 'contact@afritradeos.co.za',
      phone: newBiz.whatsappNumber || newBiz.phone || '+244 923 000 000',
      role: 'merchant',
      status: 'active',
      country: newBiz.country,
      countryCode: newBiz.countryCode,
      organizationName: newBiz.name,
      businessId: newBiz.id,
      verificationTier: 'unverified',
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
      notes: `Registered enterprise in ${newBiz.city}, ${newBiz.country}.`,
    };
    setPlatformUsers((prev) => [
      newMerchantUser,
      ...prev.filter((u) => u.email.toLowerCase() !== newMerchantUser.email.toLowerCase()),
    ]);

    try {
      localStorage.setItem('afritrade_auth_session', JSON.stringify(sessionData));
    } catch (e) {
      console.warn('Storage sync error:', e);
    }
    if (targetTab) {
      navigateToPage(targetTab, { business: newBiz });
    }

    // Persist to Supabase in real-time and broadcast only after authenticated save succeeds
    const syncResult = await upsertBusinessToSupabaseWithResult(newBiz);
    if (!syncResult.ok) {
      pendingCloudBusinessIdsRef.current.add(newBiz.id);
      return {
        syncedToCloud: false,
        realtimeBroadcasted: false,
        error: syncResult.error || 'Could not save listing to cloud database.',
      };
    }

    pendingCloudBusinessIdsRef.current.delete(newBiz.id);
    await upsertPlatformUserToSupabase(newMerchantUser).catch((err) => {
      console.warn('Merchant profile sync warning:', err);
    });

    const authoritativeRow = await fetchBusinessByIdFromSupabase(newBiz.id);
    if (authoritativeRow) {
      setBusinesses((prev) => prev.map((b) => (b.id === newBiz.id ? authoritativeRow : b)));
      setSelectedBusiness((prev) => (prev?.id === newBiz.id ? authoritativeRow : prev));
      setCurrentUser((prev) => (prev?.business?.id === newBiz.id ? { ...prev, business: authoritativeRow } : prev));
    }

    await broadcastRealtimeUpdate('BUSINESS_ADDED', { id: newBiz.id });
    setRealtimeSyncTick((tick) => tick + 1);
    recordTradeActivity({
      type: 'trade_match',
      title: `${newBiz.name} Listed in Directory`,
      description: `${newBiz.industry} enterprise in ${newBiz.city}, ${newBiz.country} submitted (${newBiz.verification.registrarAuthority}).`,
      country: newBiz.country,
      countryCode: newBiz.countryCode,
      verifiedBadge: 'Pending Verification',
    });

    return {
      syncedToCloud: true,
      realtimeBroadcasted: true,
    };
  };

  const handleRetryBusinessCloudSync = async (
    biz: BusinessListing
  ): Promise<{ syncedToCloud: boolean; realtimeBroadcasted: boolean; error?: string }> => {
    const syncResult = await upsertBusinessToSupabaseWithResult(biz);
    if (!syncResult.ok) {
      pendingCloudBusinessIdsRef.current.add(biz.id);
      return {
        syncedToCloud: false,
        realtimeBroadcasted: false,
        error: syncResult.error || 'Could not save listing to cloud database.',
      };
    }

    pendingCloudBusinessIdsRef.current.delete(biz.id);
    const merchantUser: PlatformUserAccount = {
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
      verificationTier: 'unverified',
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
      notes: `Registered enterprise in ${biz.city}, ${biz.country}.`,
    };
    await upsertPlatformUserToSupabase(merchantUser).catch(console.warn);
    const authoritativeRow = await fetchBusinessByIdFromSupabase(biz.id);
    if (authoritativeRow) {
      setBusinesses((prev) => [authoritativeRow, ...prev.filter((b) => b.id !== biz.id)]);
    }
    await broadcastRealtimeUpdate('BUSINESS_ADDED', { id: biz.id });
    setRealtimeSyncTick((tick) => tick + 1);
    recordTradeActivity({
      type: 'trade_match',
      title: `${biz.name} Listed in Directory`,
      description: `${biz.industry} enterprise in ${biz.city}, ${biz.country} submitted (${biz.verification.registrarAuthority}).`,
      country: biz.country,
      countryCode: biz.countryCode,
      verifiedBadge: 'Pending Verification',
    });

    return {
      syncedToCloud: true,
      realtimeBroadcasted: true,
    };
  };

  const handleUpdateBusiness = async (updated: BusinessListing) => {
    setBusinesses((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    if (selectedBusiness?.id === updated.id) {
      setSelectedBusiness(updated);
    }
    if (currentUser?.business?.id === updated.id) {
      const updatedUser = { ...currentUser, business: updated };
      setCurrentUser(updatedUser);
      try {
        localStorage.setItem('afritrade_auth_session', JSON.stringify(updatedUser));
      } catch (e) {
        console.warn('Storage sync error:', e);
      }
    }

    const existingLinkedUser = platformUsers.find((u) => u.businessId === updated.id) || null;
    const syncedUserRecord: PlatformUserAccount | null = existingLinkedUser
      ? {
          ...existingLinkedUser,
          organizationName: updated.name,
          name: updated.verification?.registeredEntityName || updated.name,
          email: updated.email || existingLinkedUser.email,
          phone: updated.whatsappNumber || updated.phone || existingLinkedUser.phone,
          country: updated.country,
          countryCode: updated.countryCode,
        }
      : null;

    if (syncedUserRecord) {
      setPlatformUsers((prev) => prev.map((u) => (u.id === syncedUserRecord.id ? syncedUserRecord : u)));
    }

    const saved = await upsertBusinessToSupabase(updated).catch(() => false);
    if (saved) {
      if (syncedUserRecord) {
        await upsertPlatformUserToSupabase(syncedUserRecord).catch(console.warn);
      }
      await broadcastRealtimeUpdate('BUSINESS_UPDATED', { id: updated.id });
      setRealtimeSyncTick((tick) => tick + 1);
    }
  };

  const handleDirectWhatsAppText = (phone: string, text: string) => {
    const clean = phone.replace(/[^0-9]/g, '');
    const url = `https://wa.me/${clean}?text=${encodeURIComponent(text)}`;
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Navigation Helpers to Webpages
  const openBusinessDetailWebpage = (b: BusinessListing) => {
    const updatedBiz: BusinessListing = { ...b, viewsCount: (b.viewsCount || 0) + 1 };
    setBusinesses((prev) => prev.map((item) => (item.id === b.id ? updatedBiz : item)));
    navigateToPage('business-detail', { business: updatedBiz, businessId: updatedBiz.id });
  };

  const openPostRFQWebpage = () => {
    navigateToPage('post-rfq');
  };

  const openCompareQuotesWebpage = (rfq: SourcingRequest) => {
    navigateToPage('compare-quotes', { rfq, rfqId: rfq.id });
  };

  const openSubmitQuoteWebpage = (rfq: SourcingRequest) => {
    navigateToPage('submit-quote', { rfq, rfqId: rfq.id });
  };

  const openReportWebpage = (b: BusinessListing) => {
    navigateToPage('report-suspicious', { business: b, businessId: b.id });
  };

  const openClaimWebpage = (b: BusinessListing) => {
    navigateToPage('claim-business', { business: b, businessId: b.id });
  };

  const handleSignOut = () => {
    setCurrentUser(null);
    setEmailJustVerified(false);
    setPendingVerificationEmail(null);
    void signOutSupabase();
    try {
      localStorage.removeItem('afritrade_auth_session');
    } catch (e) {
      console.warn('Storage error:', e);
    }
    if (!isAdminSessionActiveRef.current) {
      setQuotations([]);
      setSuspiciousReports([]);
      void hydrateFromSupabase();
    }
    navigateToPage('explore');
  };

  return (
    <div className="min-h-screen bg-black text-neutral-100 font-sans selection:bg-white selection:text-black relative pb-12">
      {/* Demo Key Quota Exceeded Banner */}
      {gmpQuotaExceeded && (
        <div className="sticky top-0 z-50 bg-amber-950/95 border-b border-amber-700/60 backdrop-blur-md px-4 py-2.5 text-xs text-amber-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              Google Maps demo quota exceeded. To lift daily limits, upgrade to your own Google Cloud billing key.
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1 rounded-lg bg-amber-400 text-black font-bold hover:bg-amber-300 transition-colors"
            >
              Upgrade Key Guide
            </a>
            <button
              type="button"
              onClick={() => setGmpQuotaExceeded(false)}
              className="text-amber-300 hover:text-white cursor-pointer"
              aria-label="Dismiss quota banner"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Motion Graphics Objects & Background */}
      <MotionBackground />

      {/* Side-Center Minimizable Menu */}
      <SideCenterMenu
        activeTab={activeTab}
        onSelectTab={(tab) => navigateToPage(tab)}
        currentUser={currentUser}
        onSignOut={handleSignOut}
        currentLang={currentLang}
        onSelectLang={handleSelectLang}
        currentCurrency={currentCurrency}
        onSelectCurrency={setCurrentCurrency}
        savedCount={savedBusinessIds.length}
      />

      {/* Offline Status & Local Cache Indicator */}
      <OfflineIndicator currentLang={currentLang} />

      {/* Auto-Detection Notification Banner */}
      <AnimatePresence>
        {detectionNotice?.shown && (
          <motion.div
            initial={{ opacity: 0, y: -16, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -16, scale: 0.98 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className="max-w-2xl mx-auto px-4 pt-3 relative z-30"
          >
            <div className="bg-neutral-900/95 backdrop-blur-xl rounded-2xl p-3 sm:p-3.5 shadow-2xl flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5 truncate">
                <div className="w-6 h-6 rounded-lg bg-white text-black flex items-center justify-center shrink-0">
                  <Globe className="w-3.5 h-3.5" />
                </div>
                <div className="truncate">
                  <span className="text-white font-bold block truncate">
                    {detectionNotice.lang === 'fr'
                      ? 'Langue détectée automatiquement : Français'
                      : detectionNotice.lang === 'pt'
                      ? 'Idioma detectado automaticamente: Português'
                      : detectionNotice.lang === 'sw'
                      ? 'Lugha iliyotambuliwa kiotomatiki: Kiswahili'
                      : 'Language auto-detected'}
                  </span>
                  <span className="text-[10px] text-neutral-400 font-mono">
                    Browser locale: {detectionNotice.locale}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleSelectLang('en')}
                  className="bg-neutral-800 hover:bg-neutral-700 text-neutral-200 hover:text-white px-3 py-1.5 rounded-xl font-semibold text-[11px] transition-colors cursor-pointer"
                >
                  {detectionNotice.lang === 'fr'
                    ? 'Passer en anglais'
                    : detectionNotice.lang === 'pt'
                    ? 'Mudar para inglês'
                    : 'Switch to English'}
                </button>
                <button
                  type="button"
                  onClick={() => setDetectionNotice(null)}
                  className="p-1 rounded-lg text-neutral-400 hover:text-white transition-colors cursor-pointer"
                  title="Dismiss notification"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content Area (Webpages) */}
      <main className="max-w-7xl mx-auto px-3 sm:px-6 py-4 sm:py-6 relative z-10">
        <RouteErrorBoundary onResetToDirectory={() => navigateToPage('explore')}>
        {/* WEBPAGE 1: DIRECTORY EXPLORATION */}
        {activeTab === 'explore' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            className="space-y-6"
          >
            <AISearchBar
              currentLang={currentLang}
              onSearch={handleAISearch}
              isLoading={isSearchingAI}
              activeQuery={searchQuery}
              onClear={handleClearSearch}
              parsedIntent={parsedIntent}
              afcftaAdvice={afcftaAdvice}
            />

            {/* Filter Toolbar (Zero Borders) */}
            <div className="p-4 sm:p-5 rounded-2xl bg-neutral-950 flex flex-wrap items-center justify-between gap-3 text-xs shadow-xl">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-neutral-400 font-mono flex items-center gap-1.5 uppercase text-[11px] font-semibold">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-white" />
                  {t.filterBy}
                </span>

                <select
                  value={filterCountry}
                  onChange={(e) => setFilterCountry(e.target.value)}
                  className="bg-neutral-900 text-white font-medium px-3 py-2 rounded-xl cursor-pointer hover:bg-neutral-850 transition-colors"
                >
                  <option value="all">{t.allCountries}</option>
                  {ALL_AFRICAN_COUNTRIES.map((c) => (
                    <option key={c.code} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>

                <select
                  value={filterType}
                  onChange={(e) => setFilterType(e.target.value)}
                  className="bg-neutral-900 text-white font-medium px-3 py-2 rounded-xl cursor-pointer hover:bg-neutral-850 transition-colors"
                >
                  <option value="all">{t.allSectors}</option>
                  <option value="manufacturer">Manufacturers</option>
                  <option value="agro_processor">Agro-Processors</option>
                  <option value="wholesaler">Wholesalers</option>
                </select>

                <button
                  type="button"
                  onClick={() => setFilterVerifiedOnly((v) => !v)}
                  className={`flex items-center gap-1.5 px-3.5 py-2 rounded-xl transition-all cursor-pointer font-semibold ${
                    filterVerifiedOnly
                      ? 'bg-white text-black shadow-md'
                      : 'bg-neutral-900 text-neutral-300 hover:text-white hover:bg-neutral-800'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{t.verifiedOnly}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setFilterAfcftaOnly((v) => !v)}
                  className={`flex items-center gap-1 px-3.5 py-2 rounded-xl transition-all cursor-pointer font-semibold ${
                    filterAfcftaOnly
                      ? 'bg-white text-black shadow-md'
                      : 'bg-neutral-900 text-neutral-300 hover:text-white hover:bg-neutral-800'
                  }`}
                >
                  <span>{t.afcftaDutyFree}</span>
                </button>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                <div className="flex items-center bg-neutral-900 rounded-xl p-0.5">
                  <button
                    type="button"
                    onClick={() => setDirectoryViewMode('grid')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                      directoryViewMode === 'grid' ? 'bg-white text-black' : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span>Grid</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDirectoryViewMode('map')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                      directoryViewMode === 'map' ? 'bg-white text-black' : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    <span>Map</span>
                  </button>
                </div>

                <a
                  href={getPathForRoute('list-business')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('list-business');
                  }}
                  className="bg-white hover:bg-neutral-200 text-black font-bold px-3 py-1.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 text-xs shadow-md"
                >
                  <PlusCircle className="w-3.5 h-3.5" />
                  <span>List Business</span>
                </a>

                <div className="text-neutral-400 font-mono text-[11px] pl-1">
                  {t.showingSuppliers} <strong className="text-white font-bold">{displayedBusinesses.length}</strong> {t.verifiedSuppliersCount}
                </div>
              </div>
            </div>

            {/* Businesses Grid or Interactive Trade Map */}
            {directoryViewMode === 'map' ? (
              <div className="bg-neutral-950 rounded-3xl p-4 sm:p-6 space-y-4 shadow-2xl border border-neutral-900">
                <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                  <div className="flex items-center gap-2 text-white font-bold">
                    <MapPin className="w-4 h-4 text-emerald-400" />
                    <span>Pan-African Verified Supplier Map ({displayedBusinesses.length})</span>
                  </div>
                  <span className="text-[11px] font-mono text-neutral-400">
                    Click any marker pin to inspect supplier credentials & launch WhatsApp
                  </span>
                </div>
                <AfricanTradeMap
                  businesses={displayedBusinesses}
                  onSelectBusiness={openBusinessDetailWebpage}
                  heightClassName="h-[460px]"
                />
              </div>
            ) : businesses.length === 0 ? (
              <div className="p-8 sm:p-12 text-center bg-neutral-950 rounded-3xl space-y-6 shadow-2xl border border-neutral-900">
                <div className="w-16 h-16 rounded-2xl bg-white text-black flex items-center justify-center mx-auto shadow-xl">
                  <Building2 className="w-8 h-8" />
                </div>
                <div className="space-y-2 max-w-lg mx-auto">
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-neutral-900 text-neutral-300 font-mono text-[11px] font-semibold">
                    <Building2 className="w-3.5 h-3.5 text-white" />
                    <span>DIRECTORY DASHBOARD · 0 BUSINESSES</span>
                  </div>
                  <h3 className="text-xl sm:text-2xl font-extrabold text-white tracking-tight">
                    No Businesses Listed in Directory Yet
                  </h3>
                  <p className="text-xs sm:text-sm text-neutral-400 leading-relaxed">
                    The directory dashboard currently contains no businesses. Verified African enterprises will appear here once you and other users list their businesses.
                  </p>
                </div>

                <div className="flex items-center justify-center pt-2">
                  <a
                    href={getPathForRoute('list-business')}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      navigateToPage('list-business');
                    }}
                    className="px-6 py-3 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors shadow-lg flex items-center gap-2 cursor-pointer"
                  >
                    <PlusCircle className="w-4 h-4" />
                    <span>List Your Business</span>
                  </a>
                </div>
              </div>
            ) : displayedBusinesses.length === 0 ? (
              <div className="p-12 text-center bg-neutral-950 rounded-3xl space-y-3 shadow-2xl">
                <Building2 className="w-10 h-10 text-neutral-600 mx-auto" />
                <p className="text-sm font-semibold text-white">{t.noBusinessesMatched}</p>
                <p className="text-xs text-neutral-400 max-w-md mx-auto">
                  {t.noBusinessesDesc}
                </p>
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="bg-white text-black hover:bg-neutral-200 text-xs font-bold px-5 py-2 rounded-xl transition-colors cursor-pointer"
                >
                  {t.resetFilters}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {displayedBusinesses.map((biz) => (
                  <BusinessCard
                    key={biz.id}
                    business={biz}
                    currentLang={currentLang}
                    currentCurrency={currentCurrency}
                    lowDataMode={lowDataMode}
                    onOpenDetails={openBusinessDetailWebpage}
                    onQuickWhatsApp={(b) => {
                      handleTrackWhatsAppClick(b.id);
                      openBusinessDetailWebpage(b);
                    }}
                    onQuickQuote={openBusinessDetailWebpage}
                    onReportSuspicious={openReportWebpage}
                    aiMatchReason={aiMatchMap[biz.id]}
                    isBookmarked={savedBusinessIds.includes(biz.id)}
                    onToggleBookmark={handleToggleBookmark}
                    onAddReview={handleAddReview}
                    currentUser={currentUser}
                    onRequireAuth={() => {
                      navigateToPage('enter-directory');
                    }}
                  />
                ))}
              </div>
            )}
          </motion.div>
        )}

        {/* WEBPAGE: SAVED FAVORITE SUPPLIERS TAB */}
        {currentUser && activeTab === 'saved' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            className="space-y-6"
          >
            {/* Saved Toolbar */}
            <div className="p-4 sm:p-5 rounded-2xl bg-neutral-950 flex flex-wrap items-center justify-between gap-3 text-xs shadow-xl">
              <div className="flex items-center gap-2">
                <Bookmark className="w-4 h-4 text-white fill-white" />
                <span className="text-neutral-400 font-mono text-[11px] uppercase font-semibold">
                  {t.savedFavoriteSuppliers}
                </span>
                <span className="bg-white text-black font-mono font-bold px-2 py-0.5 rounded-full text-[10px]">
                  {savedBusinesses.length}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <a
                  href={getPathForRoute('explore')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('explore');
                  }}
                  className="bg-neutral-900 hover:bg-neutral-800 text-neutral-200 text-xs px-3.5 py-1.5 rounded-xl transition-colors cursor-pointer"
                >
                  {t.exploreMoreSuppliers}
                </a>
              </div>
            </div>

            {savedBusinesses.length === 0 ? (
              <div className="p-12 text-center bg-neutral-950 rounded-3xl space-y-3 shadow-2xl">
                <Bookmark className="w-10 h-10 text-neutral-600 mx-auto" />
                <p className="text-xs font-semibold text-neutral-300">{t.noSavedSuppliersYet}</p>
                <p className="text-xs text-neutral-400 max-w-md mx-auto leading-relaxed">
                  {t.noSavedSuppliersDesc}
                </p>
                <a
                  href={getPathForRoute('explore')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('explore');
                  }}
                  className="inline-block bg-white text-black hover:bg-neutral-200 text-xs font-bold px-5 py-2.5 rounded-xl transition-colors cursor-pointer"
                >
                  {t.browseDirectory}
                </a>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {savedBusinesses.map((biz) => (
                  <BusinessCard
                    key={biz.id}
                    business={biz}
                    currentLang={currentLang}
                    currentCurrency={currentCurrency}
                    lowDataMode={lowDataMode}
                    onOpenDetails={openBusinessDetailWebpage}
                    onQuickWhatsApp={(b) => {
                      handleTrackWhatsAppClick(b.id);
                      openBusinessDetailWebpage(b);
                    }}
                    onQuickQuote={openBusinessDetailWebpage}
                    onReportSuspicious={openReportWebpage}
                    aiMatchReason={aiMatchMap[biz.id]}
                    isBookmarked={savedBusinessIds.includes(biz.id)}
                    onToggleBookmark={handleToggleBookmark}
                    onAddReview={handleAddReview}
                    currentUser={currentUser}
                    onRequireAuth={() => {
                      navigateToPage('enter-directory');
                    }}
                  />
                ))}
              </div>
            )}
          </motion.div>
        )}

        {/* ACCESS GATE FOR UNREGISTERED / UNSIGNED-IN USERS */}
        {!currentUser && !['explore', 'business-detail', 'enter-directory', 'list-business', 'super-admin'].includes(activeTab) && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className="max-w-xl mx-auto py-12 px-4"
          >
            <div className="bg-neutral-950 rounded-3xl p-8 sm:p-10 text-center space-y-6 shadow-2xl">
              <div className="w-16 h-16 rounded-2xl bg-white text-black flex items-center justify-center mx-auto shadow-lg">
                <Lock className="w-8 h-8" />
              </div>

              <div className="space-y-2">
                <span className="text-[11px] font-mono uppercase bg-neutral-900 text-neutral-300 px-3 py-1 rounded-lg font-bold">
                  {t.accessRestricted}
                </span>
                <p className="text-sm font-semibold text-white tracking-tight">
                  {t.signInOrSignUp}
                </p>
                <p className="text-xs sm:text-sm text-neutral-400 max-w-md mx-auto leading-relaxed">
                  {t.accessRestrictedDesc}
                </p>
              </div>

              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                <a
                  href={getPathForRoute('enter-directory')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('enter-directory', {
                      postAuthTarget: parseAppRoute(currentCanonicalPath),
                    });
                  }}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                >
                  <LogIn className="w-4 h-4" />
                  <span>{t.enterDirectorySignIn}</span>
                </a>

                <a
                  href={getPathForRoute('list-business')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('list-business');
                  }}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl bg-neutral-900 text-white hover:bg-neutral-800 font-bold text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Building2 className="w-4 h-4" />
                  <span>{t.listBusinessSignUp}</span>
                </a>
              </div>

              <div className="pt-2">
                <a
                  href={getPathForRoute('explore')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('explore');
                  }}
                  className="text-xs text-neutral-500 hover:text-white underline cursor-pointer"
                >
                  {t.continueBrowsing}
                </a>
              </div>
            </div>
          </motion.div>
        )}

        {/* WEBPAGE 2: PAN-AFRICAN B2B MARKETPLACE */}
        {currentUser && activeTab === 'marketplace' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          >
            <B2BMarketplace
              sourcingRequests={sourcingRequests}
              quotations={quotations}
              businesses={businesses}
              currentLang={currentLang}
              currentCurrency={currentCurrency}
              onPostNewRFQ={handlePostNewRFQ}
              onSubmitQuotation={handleSubmitQuotation}
              onDirectWhatsApp={handleDirectWhatsAppText}
              onNavigateToPostRFQ={openPostRFQWebpage}
              onNavigateToCompare={openCompareQuotesWebpage}
              onNavigateToSubmitQuote={openSubmitQuoteWebpage}
            />
          </motion.div>
        )}

        {/* WEBPAGE 3: SME DIGITAL STOREFRONT BUILDER */}
        {currentUser && activeTab === 'sme-hub' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          >
            <SMEStorefrontBuilder
              currentLang={currentLang}
              currentCurrency={currentCurrency}
              myStore={currentUser?.role === 'merchant' ? currentUser.business : undefined}
              onUpdateStore={handleUpdateBusiness}
              onOpenWhatsApp={(b) => openBusinessDetailWebpage(b)}
              onNavigateToListBusiness={() => navigateToPage('list-business')}
            />
          </motion.div>
        )}

        {/* WEBPAGE 4: RESOURCE HUB */}
        {currentUser && activeTab === 'resources' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          >
            <ResourceHub currentLang={currentLang} />
          </motion.div>
        )}

        {/* WEBPAGE 5: TRUST & AfCFTA HUB (WITH TRADE ACTIVITY FEED) */}
        {currentUser && activeTab === 'trust' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          >
            <TrustHubView
              currentLang={currentLang}
              activities={tradeActivities}
              onOpenTradeAdvisor={() => navigateToPage('trade-advisor')}
              onOpenSMEStorefront={() => navigateToPage('sme-hub')}
              onOpenResourceHub={() => navigateToPage('resources')}
            />
          </motion.div>
        )}

        {/* WEBPAGE 6: ENTER DIRECTORY (SIGN IN / SIGN OUT) */}
        {activeTab === 'enter-directory' && (
          <EnterDirectoryPage
            businesses={businesses}
            currentUser={currentUser}
            currentLang={currentLang}
            authCallbackError={authCallbackError}
            onClearAuthCallbackError={() => setAuthCallbackError(null)}
            onSignOut={handleSignOut}
            onAddBusiness={(newBiz) => handleAddNewBusiness(newBiz)}
            onSyncUserRecord={(userRec) => {
              const userAccount: PlatformUserAccount = {
                id: generateEntityId(`usr-${userRec.role}`),
                name: userRec.name,
                email: userRec.email || `${userRec.name.toLowerCase().replace(/[^a-z0-9]/g, '')}@afritradeos.co.za`,
                phone: userRec.phone || '+244 923 000 000',
                role: userRec.role,
                status: 'active',
                country: userRec.country || 'Angola',
                businessId: userRec.businessId,
                createdAt: new Date().toISOString(),
                lastLoginAt: new Date().toISOString(),
              };
              setPlatformUsers((prev) => {
                const exists = prev.some(
                  (u) => u.email.toLowerCase() === userAccount.email.toLowerCase()
                );
                if (exists) {
                  return prev.map((u) =>
                    u.email.toLowerCase() === userAccount.email.toLowerCase()
                      ? { ...u, lastLoginAt: new Date().toISOString() }
                      : u
                  );
                }
                return [userAccount, ...prev];
              });
              upsertPlatformUserToSupabase(userAccount)
                .then((ok) => {
                  if (ok) void broadcastRealtimeUpdate('USER_STATUS_UPDATED', { id: userAccount.id });
                })
                .catch(console.warn);
            }}
            onLoginSuccess={(role, business, name) => {
              const sessionData = { role, business, name };
              setCurrentUser(sessionData);
              try {
                localStorage.setItem('afritrade_auth_session', JSON.stringify(sessionData));
              } catch (e) {
                console.warn('Storage error:', e);
              }
            }}
            onNavigate={(tab) => {
              if (postAuthRoute && postAuthRoute.tab !== 'enter-directory') {
                const target = postAuthRoute;
                setPostAuthRoute(null);
                navigateToPage(target.tab, {
                  businessId: target.businessId,
                  rfqId: target.rfqId,
                });
                return;
              }
              navigateToPage(tab);
            }}
          />
        )}

        {/* WEBPAGE 7: LIST YOUR BUSINESS (SIGN UP & ONBOARDING) */}
        {activeTab === 'list-business' && (
          <ListBusinessPage
            onAddBusiness={handleAddNewBusiness}
            onRetryCloudSync={handleRetryBusinessCloudSync}
            currentLang={currentLang}
            onNavigate={(tab) => navigateToPage(tab)}
            authCallbackError={authCallbackError}
            onClearAuthCallbackError={() => setAuthCallbackError(null)}
            emailJustVerified={emailJustVerified}
            onDismissEmailVerified={() => setEmailJustVerified(false)}
            onAccountAuthenticated={({ email: userEmail, name: userName, role: userRole }) => {
              const resolvedRole: 'merchant' | 'buyer' = userRole === 'buyer' ? 'buyer' : 'merchant';
              const matchedBiz = businessesRef.current.find(
                (b) => b.email?.toLowerCase() === userEmail.toLowerCase()
              );
              const nextSession = {
                role: resolvedRole,
                business: matchedBiz,
                name: matchedBiz?.name || userName || userEmail.split('@')[0],
              };
              setCurrentUser(nextSession);
              try {
                localStorage.setItem('afritrade_auth_session', JSON.stringify(nextSession));
              } catch {
                // Ignore storage errors
              }
            }}
          />
        )}

        {/* WEBPAGE 8: BUSINESS DETAIL WEBPAGE */}
        {activeTab === 'business-detail' && selectedBusiness && (
          <BusinessDetailPage
            key={selectedBusiness.id}
            business={selectedBusiness}
            currentCurrency={currentCurrency}
            currentLang={currentLang}
            onBack={() => navigateToPage('explore')}
            onOpenReport={openReportWebpage}
            onOpenClaim={openClaimWebpage}
            onTrackInquiry={handleTrackWhatsAppClick}
            onUpdateBusiness={handleUpdateBusiness}
            isBookmarked={savedBusinessIds.includes(selectedBusiness.id)}
            onToggleBookmark={handleToggleBookmark}
            onAddReview={handleAddReview}
            currentUser={currentUser}
            onRequireAuth={() =>
              navigateToPage('enter-directory', {
                postAuthTarget: parseAppRoute(currentCanonicalPath),
              })
            }
          />
        )}

        {activeTab === 'business-detail' && !selectedBusiness && (
          <div className="max-w-lg mx-auto my-12 p-8 bg-neutral-950 rounded-3xl text-center space-y-4 border border-neutral-900">
            {isHydratingCloud || isFetchingDeepLink ? (
              <>
                <Loader2 className="w-8 h-8 text-white animate-spin mx-auto" />
                <h2 className="text-base font-bold text-white">Loading Supplier Profile</h2>
                <p className="text-xs text-neutral-400">
                  Synchronizing verified enterprise credentials from the cloud directory...
                </p>
              </>
            ) : (
              <>
                <Building2 className="w-10 h-10 text-neutral-500 mx-auto" />
                <h2 className="text-base font-bold text-white">Supplier Listing Not Found</h2>
                <p className="text-xs text-neutral-400">
                  This enterprise profile may not exist or is no longer listed in the directory.
                </p>
                <a
                  href={getPathForRoute('explore')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('explore');
                  }}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors"
                >
                  <span>Return to Verified Directory</span>
                </a>
              </>
            )}
          </div>
        )}

        {/* WEBPAGE 9: POST TENDER / SOURCING REQUEST WEBPAGE */}
        {currentUser && activeTab === 'post-rfq' && (
          <PostRFQPage
            currentLang={currentLang}
            onBack={() => navigateToPage('marketplace')}
            onSubmitRFQ={handlePostNewRFQ}
          />
        )}

        {/* WEBPAGE 10: COMPARE QUOTATIONS WEBPAGE */}
        {currentUser && activeTab === 'compare-quotes' && activeRFQForCompare && (
          <CompareQuotesPage
            key={activeRFQForCompare.id}
            rfq={activeRFQForCompare}
            quotations={quotations}
            businesses={businesses}
            currentCurrency={currentCurrency}
            currentLang={currentLang}
            onBack={() => navigateToPage('marketplace')}
            onSubmitQuoteRedirect={(rfq) => openSubmitQuoteWebpage(rfq)}
            onDirectWhatsApp={handleDirectWhatsAppText}
          />
        )}

        {currentUser && activeTab === 'compare-quotes' && !activeRFQForCompare && (
          <div className="max-w-lg mx-auto my-12 p-8 bg-neutral-950 rounded-3xl text-center space-y-4 border border-neutral-900">
            {isHydratingCloud || isFetchingDeepLink ? (
              <>
                <Loader2 className="w-8 h-8 text-white animate-spin mx-auto" />
                <h2 className="text-base font-bold text-white">Loading Tender Quotations</h2>
                <p className="text-xs text-neutral-400">Fetching tender details and supplier bids...</p>
              </>
            ) : (
              <>
                <h2 className="text-base font-bold text-white">Tender Not Selected</h2>
                <p className="text-xs text-neutral-400">Select a B2B tender from the marketplace to compare quotations.</p>
                <a
                  href={getPathForRoute('marketplace')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('marketplace');
                  }}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors"
                >
                  <span>Go to B2B Marketplace</span>
                </a>
              </>
            )}
          </div>
        )}

        {/* WEBPAGE 11: SUBMIT QUOTATION WEBPAGE */}
        {currentUser && activeTab === 'submit-quote' && activeRFQForQuote && (
          <SubmitQuotePage
            key={activeRFQForQuote.id}
            rfq={activeRFQForQuote}
            businesses={currentUser?.role === 'merchant' && currentUser.business ? [currentUser.business] : []}
            currentLang={currentLang}
            onBack={() => navigateToPage('marketplace')}
            onSubmitQuotation={handleSubmitQuotation}
          />
        )}

        {currentUser && activeTab === 'submit-quote' && !activeRFQForQuote && (
          <div className="max-w-lg mx-auto my-12 p-8 bg-neutral-950 rounded-3xl text-center space-y-4 border border-neutral-900">
            {isHydratingCloud || isFetchingDeepLink ? (
              <>
                <Loader2 className="w-8 h-8 text-white animate-spin mx-auto" />
                <h2 className="text-base font-bold text-white">Loading Sourcing Request</h2>
                <p className="text-xs text-neutral-400">Synchronizing tender specifications from the cloud...</p>
              </>
            ) : (
              <>
                <h2 className="text-base font-bold text-white">Tender Not Selected</h2>
                <p className="text-xs text-neutral-400">Choose an open tender in the marketplace to submit a supplier quotation.</p>
                <a
                  href={getPathForRoute('marketplace')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('marketplace');
                  }}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors"
                >
                  <span>Go to B2B Marketplace</span>
                </a>
              </>
            )}
          </div>
        )}

        {/* WEBPAGE 12: CROSS-BORDER CORRIDOR ADVISOR WEBPAGE */}
        {currentUser && activeTab === 'trade-advisor' && (
          <CrossBorderAdvisorPage
            currentLang={currentLang}
            onBack={() => navigateToPage('explore')}
          />
        )}

        {/* WEBPAGE 13: REPORT SUSPICIOUS LISTING WEBPAGE */}
        {activeTab === 'report-suspicious' && targetBusinessForAction && (
          <ReportSuspiciousPage
            key={targetBusinessForAction.id}
            business={targetBusinessForAction}
            currentLang={currentLang}
            onBack={() => {
              if (selectedBusiness) {
                navigateToPage('business-detail', { business: selectedBusiness });
              } else {
                navigateToPage('explore');
              }
            }}
            onSubmitReport={async (rep) => {
              const newReport: SuspiciousListingReport = {
                id: generateEntityId('rep'),
                businessId: rep.businessId,
                businessName: rep.businessName,
                reason: rep.reason || 'other',
                description: rep.details || '',
                reporterContact: rep.reporterEmail || '',
                createdAt: new Date().toISOString(),
                status: 'investigating',
              };
              setSuspiciousReports((prev) => [newReport, ...prev]);
              const saved = await insertReportToSupabase(newReport).catch(() => false);
              if (saved) {
                void broadcastRealtimeUpdate('REPORT_UPDATED', { id: newReport.id });
                setRealtimeSyncTick((tick) => tick + 1);
              }
            }}
          />
        )}

        {/* WEBPAGE 14: CLAIM BUSINESS WEBPAGE */}
        {activeTab === 'claim-business' && targetBusinessForAction && (
          <ClaimListingPage
            key={targetBusinessForAction.id}
            business={targetBusinessForAction}
            currentLang={currentLang}
            onBack={() => {
              if (selectedBusiness) {
                navigateToPage('business-detail', { business: selectedBusiness });
              } else {
                navigateToPage('explore');
              }
            }}
            onClaimSubmitted={(_bizId, info) => {
              // Claim is persisted server-side in Super Admin verification queue; signal admin to refresh with zero PII.
              void broadcastRealtimeUpdate('CLAIM_SUBMITTED', info?.claimId ? { id: info.claimId } : undefined);
              setRealtimeSyncTick((tick) => tick + 1);
            }}
          />
        )}

        {(activeTab === 'report-suspicious' || activeTab === 'claim-business') && !targetBusinessForAction && (
          <div className="max-w-lg mx-auto my-12 p-8 bg-neutral-950 rounded-3xl text-center space-y-4 border border-neutral-900">
            {isHydratingCloud || isFetchingDeepLink ? (
              <>
                <Loader2 className="w-8 h-8 text-white animate-spin mx-auto" />
                <h2 className="text-base font-bold text-white">Loading Enterprise Record</h2>
                <p className="text-xs text-neutral-400">Fetching registered profile details...</p>
              </>
            ) : (
              <>
                <Building2 className="w-10 h-10 text-neutral-500 mx-auto" />
                <h2 className="text-base font-bold text-white">Target Enterprise Not Found</h2>
                <p className="text-xs text-neutral-400">
                  Select a business from the verified directory to {activeTab === 'claim-business' ? 'claim ownership' : 'submit a report'}.
                </p>
                <a
                  href={getPathForRoute('explore')}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigateToPage('explore');
                  }}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black font-bold text-xs hover:bg-neutral-200 transition-colors"
                >
                  <span>Return to Verified Directory</span>
                </a>
              </>
            )}
          </div>
        )}

        {/* WEBPAGE 15: SUPER ADMIN PORTAL (FULL ACCESS & DATA MANAGEMENT) */}
        {activeTab === 'super-admin' && (
          <SuperAdminPortalPage
            businesses={businesses}
            sourcingRequests={sourcingRequests}
            quotations={quotations}
            reports={suspiciousReports}
            users={platformUsers}
            realtimeSyncTick={realtimeSyncTick}
            onApplyAdminSnapshot={handleApplyAdminSnapshot}
            onAdminAuthChange={(active) => {
              const wasActive = isAdminSessionActiveRef.current;
              isAdminSessionActiveRef.current = active;
              if (wasActive && !active) {
                setPlatformUsers([]);
                setSuspiciousReports([]);
                setQuotations([]);
                void hydrateFromSupabase();
              }
            }}
            onUpdateBusinesses={(list) => {
              const prevMap = new Map(businesses.map((item) => [item.id, item]));
              businesses
                .filter((oldItem) => !list.some((n) => n.id === oldItem.id))
                .forEach((oldItem) => {
                  void broadcastRealtimeUpdate('BUSINESS_DELETED', { id: oldItem.id });
                });
              list.forEach((item) => {
                const prev = prevMap.get(item.id);
                if (!prev || JSON.stringify(prev) !== JSON.stringify(item)) {
                  void broadcastRealtimeUpdate(prev ? 'BUSINESS_UPDATED' : 'BUSINESS_ADDED', { id: item.id });
                }
              });
              setBusinesses(list);
              if (selectedBusiness && !list.some((n) => n.id === selectedBusiness.id)) {
                setSelectedBusiness(null);
              }
            }}
            onUpdateSourcingRequests={(rfqList) => {
              const prevMap = new Map(sourcingRequests.map((item) => [item.id, item]));
              sourcingRequests
                .filter((oldItem) => !rfqList.some((n) => n.id === oldItem.id))
                .forEach((oldItem) => {
                  void broadcastRealtimeUpdate('RFQ_DELETED', { id: oldItem.id });
                });
              rfqList.forEach((rfq) => {
                const prev = prevMap.get(rfq.id);
                if (!prev || JSON.stringify(prev) !== JSON.stringify(rfq)) {
                  void broadcastRealtimeUpdate(prev ? 'RFQ_STATUS_TOGGLED' : 'RFQ_POSTED', { id: rfq.id });
                }
              });
              setSourcingRequests(rfqList);
            }}
            onUpdateQuotations={(quoteList) => {
              const prevMap = new Map(quotations.map((item) => [item.id, item]));
              quotations
                .filter((oldItem) => !quoteList.some((n) => n.id === oldItem.id))
                .forEach((oldItem) => {
                  void broadcastRealtimeUpdate('QUOTE_DELETED', { id: oldItem.id });
                });
              quoteList.forEach((q) => {
                const prev = prevMap.get(q.id);
                if (!prev) void broadcastRealtimeUpdate('QUOTE_SUBMITTED', { id: q.id });
              });
              setQuotations(quoteList);
            }}
            onUpdateReports={(repList) => {
              const prevMap = new Map(suspiciousReports.map((item) => [item.id, item]));
              suspiciousReports
                .filter((oldItem) => !repList.some((n) => n.id === oldItem.id))
                .forEach((oldItem) => {
                  void broadcastRealtimeUpdate('REPORT_DELETED', { id: oldItem.id });
                });
              repList.forEach((rep) => {
                const prev = prevMap.get(rep.id);
                if (!prev || JSON.stringify(prev) !== JSON.stringify(rep)) {
                  void broadcastRealtimeUpdate('REPORT_UPDATED', { id: rep.id });
                }
              });
              setSuspiciousReports(repList);
            }}
            onUpdateUsers={(userList) => {
              const prevMap = new Map(platformUsers.map((item) => [item.id, item]));
              platformUsers
                .filter((oldItem) => !userList.some((n) => n.id === oldItem.id))
                .forEach((oldItem) => {
                  void broadcastRealtimeUpdate('USER_DELETED', { id: oldItem.id });
                });
              userList.forEach((u) => {
                const prev = prevMap.get(u.id);
                if (!prev || JSON.stringify(prev) !== JSON.stringify(u)) {
                  void broadcastRealtimeUpdate('USER_STATUS_UPDATED', { id: u.id });
                }
              });
              setPlatformUsers(userList);
            }}
            onBackToDirectory={() => navigateToPage('explore')}
            currentLang={currentLang}
          />
        )}
        </RouteErrorBoundary>
      </main>

      {/* Footer */}
      <footer className="mt-16 pb-8 text-center text-xs text-neutral-500 font-mono tracking-wide relative z-10 space-y-3">
        <div className="flex items-center justify-center">
          <a
            href={getPathForRoute('super-admin')}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              navigateToPage('super-admin');
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-neutral-900 hover:bg-neutral-850 text-neutral-400 hover:text-white transition-all text-[11px] font-semibold cursor-pointer border border-neutral-800 hover:border-neutral-700 shadow-sm group"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400 group-hover:scale-110 transition-transform" />
            <span>Admin Portal</span>
          </a>
        </div>

        <p>
          {t.poweredBy}{' '}
          <a
            href="https://afritradeos.co.za"
            target="_blank"
            rel="noopener noreferrer"
            className="text-neutral-300 hover:text-white underline underline-offset-4 transition-colors font-medium"
          >
            afritradeos.co.za
          </a>
        </p>
      </footer>
    </div>
  );
}

