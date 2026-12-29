import React, { useState } from 'react';
import { motion } from 'motion/react';
import {
  LogIn,
  ShieldCheck,
  ArrowRight,
  UserCheck,
  Lock,
  CheckCircle2,
  Mail,
} from 'lucide-react';
import { BusinessListing, LanguageCode } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { getAfricanCountryByName } from '../utils/africanCountries';
import {
  signInWithSupabase,
  signUpWithSupabase,
  isUserEmailVerified,
  isEmailNotConfirmedError,
  getPendingVerificationEmail,
  setPendingVerificationEmail,
} from '../utils/supabaseClient';
import { generateEntityId } from '../utils/superAdminStorage';
import { VerifyEmailPrompt } from '../components/VerifyEmailPrompt';

interface EnterDirectoryPageProps {
  businesses: BusinessListing[];
  onLoginSuccess: (userType: 'merchant' | 'buyer', business?: BusinessListing, name?: string) => void;
  onAddBusiness?: (newBiz: BusinessListing) => Promise<{ syncedToCloud?: boolean; error?: string } | void> | void;
  onSyncUserRecord?: (userRecord: {
    role: 'merchant' | 'buyer';
    name: string;
    email?: string;
    phone?: string;
    country?: string;
    businessId?: string;
  }) => void;
  onNavigate: (tab: string) => void;
  currentUser?: { role: 'merchant' | 'buyer'; business?: BusinessListing; name?: string } | null;
  onSignOut?: () => void;
  currentLang?: LanguageCode;
  authCallbackError?: string | null;
  onClearAuthCallbackError?: () => void;
}

export const EnterDirectoryPage: React.FC<EnterDirectoryPageProps> = ({
  businesses,
  onLoginSuccess,
  onAddBusiness,
  onSyncUserRecord,
  onNavigate,
  currentUser,
  onSignOut,
  currentLang = 'en',
  authCallbackError = null,
  onClearAuthCallbackError,
}) => {
  const t = TRANSLATIONS[currentLang] || TRANSLATIONS.en;
  const [role, setRole] = useState<'merchant' | 'buyer'>('buyer');
  const [buyerOrg, setBuyerOrg] = useState('');
  const [newMerchantName, setNewMerchantName] = useState('');
  const [newMerchantCountry] = useState('Angola');
  const [signedIn, setSignedIn] = useState(false);

  // Cloud Auth State (sole authentication method)
  const [cloudEmail, setCloudEmail] = useState('');
  const [cloudPassword, setCloudPassword] = useState('');
  const [cloudAuthType, setCloudAuthType] = useState<'signin' | 'signup'>('signin');
  const [authError, setAuthError] = useState('');
  const [isSubmittingAuth, setIsSubmittingAuth] = useState(false);
  const [pendingVerifyEmail, setPendingVerifyEmail] = useState<string | null>(() => {
    const stored = getPendingVerificationEmail();
    return stored || null;
  });
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);

  const buildQuickMerchant = (merchantName: string, countryName: string, contactEmail?: string): BusinessListing => {
    const countryData = getAfricanCountryByName(countryName);
    const bizId = generateEntityId('biz');
    return {
      id: bizId,
      name: merchantName.trim(),
      tagline: 'Commercial Enterprise on AfriTrade Trust',
      country: countryData.name,
      countryCode: countryData.code,
      city: `${countryData.name} Commercial Hub`,
      address: `${countryData.name}`,
      primaryLanguage: countryData.primaryLang,
      supportedLanguages: ['en', countryData.primaryLang],
      businessType: 'manufacturer',
      industry: 'Industrial & Commercial Supply',
      phone: '+244923000000',
      whatsappNumber: '+244923000000',
      email: contactEmail || 'contact@enterprise.com',
      yearEstablished: 2022,
      employeeCount: '25-50 employees',
      verification: {
        tier: 'unverified',
        registeredEntityName: merchantName.trim(),
        registrationNumber: `REG-${bizId.slice(-6).toUpperCase()}`,
        registrarAuthority: countryData.authority,
        registrationYear: 2022,
        phoneVerified: false,
        emailVerified: false,
        physicalSiteAudited: false,
        auditDate: '',
        independentCertifications: [],
        selfClaimedCertifications: [],
        suspiciousReportsCount: 0,
      },
      tradeReadiness: {
        afcftaRegistered: true,
        countriesServed: [countryData.name, 'Regional Economic Community'],
        exportExperienceYears: 3,
        incoterms: ['FOB', 'CIF'],
        acceptedPaymentMethods: ['Trade Escrow / AfriTrade', 'Bank Wire (SWIFT)', 'Mobile Money (M-Pesa/MoMo/Multicaixa)'],
        tradeDocumentsReady: ['Certificate of Origin', 'Commercial Invoice'],
        mainCorridors: [`${countryData.name} Cross-Border Trade Corridor`],
      },
      products: [
        {
          id: generateEntityId('prod'),
          name: 'Commercial Wholesale Goods',
          category: 'Industrial & Commercial Supply',
          description: 'Wholesale inventory ready for regional delivery.',
          unitPriceUSD: 1.0,
          moq: '500 units',
          leadTimeDays: 7,
          specifications: ['AfCFTA Standard Conformance'],
          imageUrl: 'https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=600&q=80',
        },
      ],
      about: `${merchantName.trim()} is a commercial enterprise operating in ${countryData.name}.`,
      coverImage: 'https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=1200&q=80',
      logoImage: 'https://images.unsplash.com/photo-1563986768609-322da13575f3?auto=format&fit=crop&w=200&q=80',
      rating: 0,
      reviewCount: 0,
      claimedByOwner: false,
      viewsCount: 1,
      whatsappClicksCount: 0,
      rfqsReceivedCount: 0,
      reviews: [],
    };
  };

  const handleCloudAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudEmail || !cloudPassword) return;
    setIsSubmittingAuth(true);
    setAuthError('');

    try {
      let signedUserMeta: any = null;
      const trimmedEmail = cloudEmail.trim();
      onClearAuthCallbackError?.();

      if (cloudAuthType === 'signup') {
        const displayName =
          role === 'merchant'
            ? newMerchantName.trim() || 'Merchant Account'
            : buyerOrg.trim() || trimmedEmail.split('@')[0];
        const redirectTarget =
          typeof window !== 'undefined'
            ? `${window.location.origin}${role === 'merchant' ? '/list-business' : '/sign-in'}`
            : undefined;
        const { user, session, error } = await signUpWithSupabase(
          trimmedEmail,
          cloudPassword,
          {
            role,
            name: displayName,
            country: newMerchantCountry,
          },
          { emailRedirectTo: redirectTarget }
        );
        if (error) {
          const lowerErr = error.toLowerCase();
          if (lowerErr.includes('already registered') || lowerErr.includes('already exists')) {
            setCloudAuthType('signin');
            setAuthError('An account with this email already exists. Please sign in.');
          } else {
            setAuthError(error);
          }
          setIsSubmittingAuth(false);
          return;
        }
        if (!session || !isUserEmailVerified(user)) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice(null);
          setIsSubmittingAuth(false);
          return;
        }
        signedUserMeta = user?.user_metadata;
      } else {
        const { user, session, error } = await signInWithSupabase(trimmedEmail, cloudPassword);
        if (error && isEmailNotConfirmedError(error)) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice(
            'Your email address has not been verified yet. Confirm the link in your inbox or resend a new one below.'
          );
          setIsSubmittingAuth(false);
          return;
        }
        if (error || !session) {
          setAuthError(error || 'Sign-in failed. Please check your email and password.');
          setIsSubmittingAuth(false);
          return;
        }
        if (!isUserEmailVerified(user)) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice('Please verify your email address before accessing your account.');
          setIsSubmittingAuth(false);
          return;
        }
        signedUserMeta = user?.user_metadata;
      }

      setSignedIn(true);
      setTimeout(async () => {
        const resolvedRole: 'merchant' | 'buyer' =
          signedUserMeta?.role === 'merchant' || signedUserMeta?.role === 'buyer'
            ? signedUserMeta.role
            : role;

        if (resolvedRole === 'merchant') {
          let matched = businesses.find(
            (b) => b.email?.toLowerCase() === trimmedEmail.toLowerCase()
          );

          if (!matched && (newMerchantName.trim() || signedUserMeta?.name)) {
            matched = buildQuickMerchant(
              newMerchantName.trim() || signedUserMeta?.name || trimmedEmail.split('@')[0],
              signedUserMeta?.country || newMerchantCountry,
              trimmedEmail
            );
            await onAddBusiness?.(matched);
          }

          onSyncUserRecord?.({
            role: 'merchant',
            name: matched?.name || newMerchantName || trimmedEmail.split('@')[0],
            email: trimmedEmail,
            country: matched?.country || newMerchantCountry,
            businessId: matched?.id,
          });
          onLoginSuccess('merchant', matched);
          onNavigate('sme-hub');
        } else {
          const buyerName =
            buyerOrg.trim() || signedUserMeta?.name || trimmedEmail.split('@')[0];
          onSyncUserRecord?.({
            role: 'buyer',
            name: buyerName,
            email: trimmedEmail,
            country: signedUserMeta?.country || newMerchantCountry,
          });
          onLoginSuccess('buyer', undefined, buyerName);
          onNavigate('marketplace');
        }
      }, 650);
    } catch (err: any) {
      setAuthError(err.message || 'Authentication error');
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  // Authenticated account management view
  if (currentUser) {
    return (
      <motion.div
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        className="max-w-md mx-auto space-y-6 pt-4"
      >
        <div className="bg-neutral-950 rounded-3xl p-8 space-y-5 text-center shadow-2xl">
          <div className="w-16 h-16 rounded-2xl bg-white text-black flex items-center justify-center mx-auto shadow-md">
            <UserCheck className="w-8 h-8" />
          </div>

          <div className="space-y-1">
            <div className="text-base font-bold text-white tracking-tight pt-1">
              {currentUser.business ? currentUser.business.name : currentUser.name || 'Authenticated User'}
            </div>
            {currentUser.business && (
              <p className="text-xs text-neutral-400 font-mono">
                {currentUser.business.city}, {currentUser.business.country} · Registry: {currentUser.business.verification.registrationNumber}
              </p>
            )}
          </div>

          <div className="p-4 rounded-2xl bg-neutral-900 text-left space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-neutral-400 font-mono">{t.sessionSecurity}</span>
              <span className="text-white font-bold flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 text-white" />
                {t.activeVerified}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-neutral-400 font-mono">{t.afcftaTradeAuthority}</span>
              <span className="text-white font-semibold">Enabled</span>
            </div>
          </div>

          <div className="pt-2 flex flex-col gap-2">
            {currentUser.role === 'merchant' ? (
              <button
                type="button"
                onClick={() => onNavigate('sme-hub')}
                className="w-full py-3 bg-white text-black hover:bg-neutral-200 font-bold text-xs rounded-xl transition-all cursor-pointer shadow-lg"
              >
                Manage Digital Storefront
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onNavigate('marketplace')}
                className="w-full py-3 bg-white text-black hover:bg-neutral-200 font-bold text-xs rounded-xl transition-all cursor-pointer shadow-lg"
              >
                Go to B2B Marketplace
              </button>
            )}

            {onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                className="w-full py-2.5 text-xs text-neutral-400 hover:text-white hover:bg-neutral-900 rounded-xl transition-colors cursor-pointer"
              >
                {t.navSignOut}
              </button>
            )}
          </div>
        </div>
      </motion.div>
    );
  }

  if (pendingVerifyEmail) {
    return (
      <div className="max-w-lg mx-auto pt-6">
        <VerifyEmailPrompt
          email={pendingVerifyEmail}
          context={role === 'merchant' ? 'list-business' : 'directory'}
          redirectPath={role === 'merchant' ? '/list-business' : '/sign-in'}
          variant="card"
          initialNotice={verifyNotice || authCallbackError}
          onVerified={({ email: verifiedEmail, name: verifiedName, role: verifiedRole }) => {
            setPendingVerifyEmail(null);
            setVerifyNotice(null);
            const resolvedRole: 'merchant' | 'buyer' = verifiedRole || role;
            const matched =
              resolvedRole === 'merchant'
                ? businesses.find((b) => b.email?.toLowerCase() === verifiedEmail.toLowerCase())
                : undefined;
            const displayName =
              matched?.name || verifiedName || newMerchantName.trim() || buyerOrg.trim() || verifiedEmail.split('@')[0];
            onLoginSuccess(resolvedRole, matched, displayName);
            if (resolvedRole === 'merchant') {
              onNavigate(matched ? 'sme-hub' : 'list-business');
            } else {
              onNavigate('marketplace');
            }
          }}
          onGoToSignIn={(targetEmail) => {
            setPendingVerificationEmail(null);
            setPendingVerifyEmail(null);
            setVerifyNotice(null);
            setCloudAuthType('signin');
            setCloudEmail(targetEmail);
            setAuthError('');
          }}
          onChangeEmail={(targetEmail) => {
            setPendingVerifyEmail(null);
            setVerifyNotice(null);
            setCloudAuthType('signup');
            setCloudEmail(targetEmail);
            setAuthError('');
          }}
        />
      </div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
      className="max-w-md mx-auto space-y-6 pt-4"
    >
      {/* Page Header */}
      <div className="bg-neutral-950 rounded-3xl p-6 sm:p-8 space-y-3 text-center shadow-2xl">
        <div className="w-12 h-12 rounded-2xl bg-white text-black flex items-center justify-center mx-auto shadow-md">
          <LogIn className="w-6 h-6" />
        </div>
        <p className="text-xs text-neutral-400 max-w-sm mx-auto leading-relaxed pt-1">
          {t.enterDirectoryDesc}
        </p>

        {/* Role Segmented Switcher */}
        <div className="pt-2 flex rounded-2xl bg-neutral-900 p-1">
          <button
            type="button"
            onClick={() => {
              setRole('buyer');
              setAuthError('');
            }}
            className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer ${
              role === 'buyer'
                ? 'bg-white text-black shadow-md'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            {t.commercialBuyer}
          </button>
          <button
            type="button"
            onClick={() => {
              setRole('merchant');
              setAuthError('');
            }}
            className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer ${
              role === 'merchant'
                ? 'bg-white text-black shadow-md'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            {t.verifiedBusiness}
          </button>
        </div>
      </div>

      {signedIn ? (
        <motion.div
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          className="bg-neutral-950 rounded-3xl p-8 text-center space-y-3 shadow-2xl"
        >
          <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
          <h3 className="text-base font-bold text-white">Authentication Verified</h3>
          <p className="text-xs text-neutral-400">
            Signed in with your verified account. Routing to your dashboard...
          </p>
        </motion.div>
      ) : (
        <form
          onSubmit={handleCloudAuth}
          className="bg-neutral-950 rounded-3xl p-6 sm:p-8 space-y-4 shadow-2xl text-xs"
        >
          <div className="flex items-center justify-between pb-2">
            <span className="font-bold text-white flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>Cloud Account</span>
            </span>
            <div className="flex gap-1 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setCloudAuthType('signin');
                  setAuthError('');
                }}
                className={`px-2.5 py-1 rounded-lg cursor-pointer transition-colors ${
                  cloudAuthType === 'signin' ? 'bg-neutral-800 text-white font-bold' : 'text-neutral-400 hover:text-white'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setCloudAuthType('signup');
                  setAuthError('');
                }}
                className={`px-2.5 py-1 rounded-lg cursor-pointer transition-colors ${
                  cloudAuthType === 'signup' ? 'bg-neutral-800 text-white font-bold' : 'text-neutral-400 hover:text-white'
                }`}
              >
                Sign Up
              </button>
            </div>
          </div>

          <div className="h-px bg-neutral-900" />

          {(authError || authCallbackError) && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-950/60 ring-1 ring-inset ring-red-800/40 text-red-300 text-xs leading-relaxed"
            >
              {authError || authCallbackError}
            </div>
          )}

          {cloudAuthType === 'signup' && role === 'merchant' && (
            <div>
              <label className="block text-neutral-400 mb-1.5 font-medium">Enterprise Legal Name</label>
              <input
                type="text"
                required
                value={newMerchantName}
                onChange={(e) => setNewMerchantName(e.target.value)}
                placeholder="e.g. Luanda Food Packaging SARL"
                className="w-full bg-neutral-900 text-white px-3.5 py-2.5 rounded-xl font-medium focus-visible:ring-2 focus-visible:ring-white"
              />
            </div>
          )}

          {cloudAuthType === 'signup' && role === 'buyer' && (
            <div>
              <label className="block text-neutral-400 mb-1.5 font-medium">Organization / Trading Entity</label>
              <input
                type="text"
                required
                value={buyerOrg}
                onChange={(e) => setBuyerOrg(e.target.value)}
                placeholder="e.g. African Commercial Enterprise Ltd"
                className="w-full bg-neutral-900 text-white px-3.5 py-2.5 rounded-xl font-medium focus-visible:ring-2 focus-visible:ring-white"
              />
            </div>
          )}

          <div>
            <label className="block text-neutral-400 mb-1.5 font-medium">Account Email</label>
            <div className="relative">
              <Mail className="w-4 h-4 text-neutral-500 absolute left-3 top-3 pointer-events-none" />
              <input
                type="email"
                required
                autoComplete="email"
                value={cloudEmail}
                onChange={(e) => setCloudEmail(e.target.value)}
                placeholder="user@company.co.za"
                className="w-full bg-neutral-900 text-white pl-9 pr-3.5 py-2.5 rounded-xl font-mono focus-visible:ring-2 focus-visible:ring-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-neutral-400 mb-1.5 font-medium">Password</label>
            <div className="relative">
              <Lock className="w-4 h-4 text-neutral-500 absolute left-3 top-3 pointer-events-none" />
              <input
                type="password"
                required
                minLength={6}
                autoComplete={cloudAuthType === 'signup' ? 'new-password' : 'current-password'}
                value={cloudPassword}
                onChange={(e) => setCloudPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full bg-neutral-900 text-white pl-9 pr-3.5 py-2.5 rounded-xl font-mono focus-visible:ring-2 focus-visible:ring-white"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isSubmittingAuth}
            className="w-full bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-black font-bold py-3 rounded-xl transition-all cursor-pointer flex items-center justify-center gap-2 mt-2 shadow-lg"
          >
            {isSubmittingAuth ? (
              <span className="flex items-center gap-2">
                <span className="w-3.5 h-3.5 rounded-full bg-black/25 animate-pulse" />
                Connecting to Cloud...
              </span>
            ) : (
              <>
                <span>{cloudAuthType === 'signup' ? 'Create Cloud Account' : 'Sign In'}</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>

          <div className="pt-2 text-center">
            <span className="text-neutral-500">{t.needToRegister} </span>
            <button
              type="button"
              onClick={() => onNavigate('list-business')}
              className="text-white hover:underline font-bold cursor-pointer inline-flex items-center gap-1"
            >
              <span>{t.listBusinessSignUp}</span>
            </button>
          </div>
        </form>
      )}
    </motion.div>
  );
};
