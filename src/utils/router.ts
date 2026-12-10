export type AppPageTab =
  | 'explore'
  | 'saved'
  | 'marketplace'
  | 'sme-hub'
  | 'resources'
  | 'trust'
  | 'enter-directory'
  | 'list-business'
  | 'business-detail'
  | 'post-rfq'
  | 'compare-quotes'
  | 'submit-quote'
  | 'trade-advisor'
  | 'report-suspicious'
  | 'claim-business'
  | 'super-admin';

export interface RouteContext {
  tab: AppPageTab;
  businessId?: string;
  rfqId?: string;
  canonicalPath: string;
  label: string;
}

export const PAGE_PATH_MAP: Record<AppPageTab, string> = {
  explore: '/',
  saved: '/saved',
  marketplace: '/marketplace',
  'sme-hub': '/storefront',
  resources: '/resources',
  trust: '/trust-hub',
  'enter-directory': '/sign-in',
  'list-business': '/list-business',
  'business-detail': '/business',
  'post-rfq': '/post-tender',
  'compare-quotes': '/tenders/compare-quotes',
  'submit-quote': '/tenders/submit-quote',
  'trade-advisor': '/trade-advisor',
  'report-suspicious': '/report-listing',
  'claim-business': '/claim-listing',
  'super-admin': '/admin',
};

export const PAGE_LABEL_MAP: Record<AppPageTab, string> = {
  explore: 'Verified Directory',
  saved: 'Saved Suppliers',
  marketplace: 'B2B Marketplace',
  'sme-hub': 'SME Digital Storefront',
  resources: 'Resource Hub',
  trust: 'Trust & AfCFTA Hub',
  'enter-directory': 'Sign In / Directory Access',
  'list-business': 'List Your Business',
  'business-detail': 'Supplier Profile',
  'post-rfq': 'Post B2B Tender',
  'compare-quotes': 'Compare Quotations',
  'submit-quote': 'Submit Quotation',
  'trade-advisor': 'Cross-Border Trade Advisor',
  'report-suspicious': 'Report Suspicious Listing',
  'claim-business': 'Claim Business Profile',
  'super-admin': 'Admin Portal',
};

export function getPathForRoute(
  tab: string,
  context?: { businessId?: string; rfqId?: string }
): string {
  const normalizedTab = tab as AppPageTab;

  if (normalizedTab === 'business-detail') {
    return context?.businessId
      ? `/business/${encodeURIComponent(context.businessId)}`
      : '/business';
  }

  if (normalizedTab === 'report-suspicious') {
    return context?.businessId
      ? `/business/${encodeURIComponent(context.businessId)}/report`
      : '/report-listing';
  }

  if (normalizedTab === 'claim-business') {
    return context?.businessId
      ? `/business/${encodeURIComponent(context.businessId)}/claim`
      : '/claim-listing';
  }

  if (normalizedTab === 'compare-quotes') {
    return context?.rfqId
      ? `/tenders/${encodeURIComponent(context.rfqId)}/compare-quotes`
      : '/tenders/compare-quotes';
  }

  if (normalizedTab === 'submit-quote') {
    return context?.rfqId
      ? `/tenders/${encodeURIComponent(context.rfqId)}/submit-quote`
      : '/tenders/submit-quote';
  }

  return PAGE_PATH_MAP[normalizedTab] || '/';
}

export function getPageTitle(tab: string, contextName?: string): string {
  const baseLabel = PAGE_LABEL_MAP[tab as AppPageTab] || 'AfriTrade Trust';
  if (contextName) {
    return `${contextName} · ${baseLabel} · AfriTrade Trust`;
  }
  return tab === 'explore'
    ? 'AfriTrade Trust - Pan-African Business Discovery & B2B Marketplace'
    : `${baseLabel} · AfriTrade Trust`;
}

export function parseAppRoute(pathname: string, search = ''): RouteContext {
  const cleanPath = (pathname || '/').replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);

  // Support optional ?redirect=/path or ?page=tab query parameter redirects
  const redirectParam = params.get('redirect') || params.get('page');
  if (redirectParam && cleanPath === '/') {
    if (redirectParam.startsWith('/')) {
      return parseAppRoute(redirectParam, '');
    }
    if (redirectParam in PAGE_PATH_MAP) {
      const tab = redirectParam as AppPageTab;
      return {
        tab,
        canonicalPath: getPathForRoute(tab),
        label: PAGE_LABEL_MAP[tab],
      };
    }
  }

  const segments = cleanPath.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  if (segments.length === 0 || segments[0] === 'explore' || segments[0] === 'directory') {
    return { tab: 'explore', canonicalPath: '/', label: PAGE_LABEL_MAP.explore };
  }

  const [first, second, third] = segments;

  if (first === 'business') {
    if (second && third === 'report') {
      return {
        tab: 'report-suspicious',
        businessId: second,
        canonicalPath: `/business/${encodeURIComponent(second)}/report`,
        label: PAGE_LABEL_MAP['report-suspicious'],
      };
    }
    if (second && third === 'claim') {
      return {
        tab: 'claim-business',
        businessId: second,
        canonicalPath: `/business/${encodeURIComponent(second)}/claim`,
        label: PAGE_LABEL_MAP['claim-business'],
      };
    }
    return {
      tab: 'business-detail',
      businessId: second,
      canonicalPath: second ? `/business/${encodeURIComponent(second)}` : '/business',
      label: PAGE_LABEL_MAP['business-detail'],
    };
  }

  if (first === 'tenders' || first === 'rfq') {
    if (second && third === 'compare-quotes') {
      return {
        tab: 'compare-quotes',
        rfqId: second,
        canonicalPath: `/tenders/${encodeURIComponent(second)}/compare-quotes`,
        label: PAGE_LABEL_MAP['compare-quotes'],
      };
    }
    if (second && third === 'submit-quote') {
      return {
        tab: 'submit-quote',
        rfqId: second,
        canonicalPath: `/tenders/${encodeURIComponent(second)}/submit-quote`,
        label: PAGE_LABEL_MAP['submit-quote'],
      };
    }
    if (second === 'compare-quotes') {
      return {
        tab: 'compare-quotes',
        canonicalPath: '/tenders/compare-quotes',
        label: PAGE_LABEL_MAP['compare-quotes'],
      };
    }
    if (second === 'submit-quote') {
      return {
        tab: 'submit-quote',
        canonicalPath: '/tenders/submit-quote',
        label: PAGE_LABEL_MAP['submit-quote'],
      };
    }
  }

  const aliasMap: Record<string, AppPageTab> = {
    saved: 'saved',
    marketplace: 'marketplace',
    storefront: 'sme-hub',
    'sme-hub': 'sme-hub',
    resources: 'resources',
    'trust-hub': 'trust',
    trust: 'trust',
    'sign-in': 'enter-directory',
    signin: 'enter-directory',
    login: 'enter-directory',
    'enter-directory': 'enter-directory',
    'list-business': 'list-business',
    'post-tender': 'post-rfq',
    'post-rfq': 'post-rfq',
    'trade-advisor': 'trade-advisor',
    'report-listing': 'report-suspicious',
    'report-suspicious': 'report-suspicious',
    'claim-listing': 'claim-business',
    'claim-business': 'claim-business',
    admin: 'super-admin',
    'super-admin': 'super-admin',
  };

  const matchedTab = aliasMap[first];
  if (matchedTab) {
    return {
      tab: matchedTab,
      canonicalPath: getPathForRoute(matchedTab),
      label: PAGE_LABEL_MAP[matchedTab],
    };
  }

  return { tab: 'explore', canonicalPath: '/', label: PAGE_LABEL_MAP.explore };
}
