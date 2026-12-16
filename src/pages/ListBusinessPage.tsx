import React, { useState, useRef, useEffect } from 'react';
import { motion } from 'motion/react';
import {
  Building2,
  ShieldCheck,
  CheckCircle2,
  ArrowRight,
  Upload,
  MapPin,
  FileCheck2,
  Image as ImageIcon,
  Camera,
  X,
  Copy,
  AlertTriangle,
  Lock,
  Mail,
  UserCheck,
  Radio,
  Cloud,
  RefreshCw,
  Loader2,
  Eye,
  EyeOff,
  Check,
  User,
} from 'lucide-react';
import { BusinessListing, BusinessType, LanguageCode } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { ALL_AFRICAN_COUNTRIES, getAfricanCountryByName } from '../utils/africanCountries';
import { PlacesAddressPicker } from '../components/PlacesAddressPicker';
import { VerifyEmailPrompt } from '../components/VerifyEmailPrompt';
import { getCountryCenter } from '../utils/africaCoordinates';
import {
  ensureSupabaseConfigured,
  getSupabaseSession,
  signUpWithSupabase,
  signInWithSupabase,
  signOutSupabase,
  isUserEmailVerified,
  isEmailNotConfirmedError,
  getPendingVerificationEmail,
  setPendingVerificationEmail,
  subscribeToSupabaseAuth,
  registerBusinessPin,
} from '../utils/supabaseClient';
import { generateRandomPin, generateEntityId } from '../utils/superAdminStorage';

const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_RAW_IMAGE_BYTES = 5 * 1024 * 1024;

function isValidHttpImageUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function compressRasterImage(file: File, maxDimension: number, quality = 0.8): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected image file.'));
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid or corrupted image file.'));
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxDimension || height > maxDimension) {
            if (width >= height) {
              height = Math.max(1, Math.round((height * maxDimension) / width));
              width = maxDimension;
            } else {
              width = Math.max(1, Math.round((width * maxDimension) / height));
              height = maxDimension;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Image optimization is unavailable in this browser.'));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const outputMime = file.type === 'image/png' ? 'image/webp' : 'image/jpeg';
          let compressed = canvas.toDataURL(outputMime, quality);
          if (!compressed.startsWith('data:image/')) {
            compressed = canvas.toDataURL('image/jpeg', quality);
          }
          if (compressed.length > 550_000) {
            compressed = canvas.toDataURL('image/jpeg', 0.65);
          }
          if (compressed.length > 580_000) {
            reject(new Error('Image is still too large after compression. Please choose a smaller photo.'));
            return;
          }
          resolve(compressed);
        } catch {
          reject(new Error('Failed to optimize uploaded image.'));
        }
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export interface BusinessPublishResult {
  syncedToCloud: boolean;
  realtimeBroadcasted: boolean;
  awaitingEmailConfirmation?: boolean;
  error?: string;
}

interface ListBusinessPageProps {
  onAddBusiness: (newBiz: BusinessListing) => Promise<BusinessPublishResult> | void;
  onRetryCloudSync?: (biz: BusinessListing) => Promise<BusinessPublishResult>;
  onNavigate: (tab: string) => void;
  currentLang?: LanguageCode;
  authCallbackError?: string | null;
  onClearAuthCallbackError?: () => void;
  emailJustVerified?: boolean;
  onDismissEmailVerified?: () => void;
  onAccountAuthenticated?: (info: { email: string; name?: string; role?: 'merchant' | 'buyer' }) => void;
}

type OnboardingAuthStage = 'checking' | 'signup-required' | 'verify-email' | 'ready';

export const ListBusinessPage: React.FC<ListBusinessPageProps> = ({
  onAddBusiness,
  onRetryCloudSync,
  onNavigate,
  currentLang = 'en',
  authCallbackError = null,
  onClearAuthCallbackError,
  emailJustVerified = false,
  onDismissEmailVerified,
  onAccountAuthenticated,
}) => {
  const t = TRANSLATIONS[currentLang] || TRANSLATIONS.en;
  const [companyName, setCompanyName] = useState('');
  const [tagline, setTagline] = useState('');
  const [country, setCountry] = useState('Angola');
  const [city, setCity] = useState('');
  const [address, setAddress] = useState('');
  const [gpsCoordinates, setGpsCoordinates] = useState<{ lat: number; lng: number } | undefined>(undefined);
  const [businessType, setBusinessType] = useState<BusinessType>('manufacturer');
  const [industry, setIndustry] = useState('Packaging & Containers');
  const [regNumber, setRegNumber] = useState('');
  const [phone, setPhone] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [email, setEmail] = useState('');
  const [productName, setProductName] = useState('');
  const [productPrice, setProductPrice] = useState('0.85');
  const [productMOQ, setProductMOQ] = useState('1,000 units');
  const [isAfcftaReady, setIsAfcftaReady] = useState(true);

  // Required Sign-Up & Email Verification Gate State
  const [authStage, setAuthStage] = useState<OnboardingAuthStage>('checking');
  const [authSessionEmail, setAuthSessionEmail] = useState<string | null>(null);
  const [pendingVerifyEmail, setPendingVerifyEmail] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [localJustVerified, setLocalJustVerified] = useState(false);
  const [accountMode, setAccountMode] = useState<'signup' | 'signin'>('signup');
  const [accountFullName, setAccountFullName] = useState('');
  const [accountEmail, setAccountEmail] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountConfirmPassword, setAccountConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRetryingSync, setIsRetryingSync] = useState(false);

  // Logo & Cover Image Upload State
  const [logoImage, setLogoImage] = useState<string>('');
  const [logoFileName, setLogoFileName] = useState<string>('');
  const [coverImage, setCoverImage] = useState<string>('');
  const [coverFileName, setCoverFileName] = useState<string>('');
  const [logoInputMode, setLogoInputMode] = useState<'upload' | 'url'>('upload');
  const [coverInputMode, setCoverInputMode] = useState<'upload' | 'url'>('upload');

  const logoFileInputRef = useRef<HTMLInputElement>(null);
  const coverFileInputRef = useRef<HTMLInputElement>(null);
  const authStageRef = useRef<OnboardingAuthStage>(authStage);
  authStageRef.current = authStage;

  // Security PIN / One-Time View & Cloud Sync Status State
  const [submitted, setSubmitted] = useState(false);
  const [submittedBusiness, setSubmittedBusiness] = useState<BusinessListing | null>(null);
  const [publishStatus, setPublishStatus] = useState<BusinessPublishResult | null>(null);
  const [generatedSecurityPin, setGeneratedSecurityPin] = useState<string>('');
  const [copiedPin, setCopiedPin] = useState(false);
  const [acknowledgedPinSaved, setAcknowledgedPinSaved] = useState(false);
  const [formNotice, setFormNotice] = useState<string | null>(null);

  const selectedCountryData = getAfricanCountryByName(country);

  const unlockListingForVerifiedUser = (
    userEmail: string,
    markJustVerified: boolean,
    meta?: { name?: string; role?: 'merchant' | 'buyer' }
  ) => {
    setPendingVerificationEmail(null);
    setPendingVerifyEmail(null);
    setVerifyNotice(null);
    setAuthError(null);
    setAuthSessionEmail(userEmail);
    setAccountEmail(userEmail);
    setEmail((prev) => (prev.trim() ? prev : userEmail));
    if (markJustVerified) {
      setLocalJustVerified(true);
    }
    setAuthStage('ready');
    onAccountAuthenticated?.({ email: userEmail, name: meta?.name, role: meta?.role });
  };

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    const evaluateSession = (
      user: { email?: string; email_confirmed_at?: string; confirmed_at?: string; user_metadata?: any } | null,
      session: unknown | null,
      isVerificationUpdate: boolean
    ) => {
      if (!active) return;
      if (session && user?.email && isUserEmailVerified(user as any)) {
        const hadPending = Boolean(getPendingVerificationEmail()) || authStageRef.current === 'verify-email';
        const meta = user.user_metadata || {};
        unlockListingForVerifiedUser(user.email, hadPending || isVerificationUpdate, {
          name: typeof meta.name === 'string' ? meta.name : undefined,
          role: meta.role === 'merchant' || meta.role === 'buyer' ? meta.role : undefined,
        });
        return;
      }
      if (user?.email && !isUserEmailVerified(user as any)) {
        setAuthSessionEmail(null);
        setPendingVerificationEmail(user.email);
        setPendingVerifyEmail(user.email);
        setAccountEmail(user.email);
        setAuthStage('verify-email');
        return;
      }
      const storedPending = getPendingVerificationEmail();
      if (storedPending) {
        setAuthSessionEmail(null);
        setPendingVerifyEmail(storedPending);
        setAccountEmail(storedPending);
        setAuthStage('verify-email');
        return;
      }
      setAuthSessionEmail(null);
      setAuthStage('signup-required');
    };

    getSupabaseSession().then(({ user, session }) => {
      evaluateSession(user, session, false);
    });

    subscribeToSupabaseAuth((event, session) => {
      if (!active) return;
      if (event === 'SIGNED_OUT') {
        setAuthSessionEmail(null);
        setPendingVerifyEmail(null);
        setAccountPassword('');
        setAccountConfirmPassword('');
        setLocalJustVerified(false);
        setSubmitted(false);
        setAuthStage('signup-required');
        return;
      }
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        evaluateSession(session?.user || null, session, event === 'USER_UPDATED');
      }
    }).then((unsub) => {
      if (!active) {
        unsub();
        return;
      }
      unsubscribe = unsub;
    });

    return () => {
      active = false;
      if (unsubscribe) unsubscribe();
    };
  }, []);

  const handleCorporateEmailChange = (val: string) => {
    setEmail(val);
  };

  const handleGateAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAuthenticating) return;

    setAuthError(null);
    setVerifyNotice(null);
    onClearAuthCallbackError?.();

    const trimmedEmail = accountEmail.trim();
    const trimmedName = accountFullName.trim();

    if (accountMode === 'signup' && trimmedName.length < 2) {
      setAuthError('Please enter your full name or company name.');
      return;
    }
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmedEmail)) {
      setAuthError('Please enter a valid email address.');
      return;
    }
    if (accountPassword.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }
    if (accountMode === 'signup' && accountPassword !== accountConfirmPassword) {
      setAuthError('Passwords do not match. Please re-enter your password.');
      return;
    }

    setIsAuthenticating(true);
    try {
      const configured = await ensureSupabaseConfigured();
      if (!configured) {
        setAuthError('Account registration is temporarily unavailable. Please try again once cloud auth is connected.');
        return;
      }

      const redirectUrl =
        typeof window !== 'undefined' ? `${window.location.origin}/list-business` : undefined;

      if (accountMode === 'signup') {
        const signUpRes = await signUpWithSupabase(
          trimmedEmail,
          accountPassword,
          {
            name: trimmedName,
            role: 'merchant',
          },
          { emailRedirectTo: redirectUrl }
        );

        if (signUpRes.error) {
          const lowerErr = signUpRes.error.toLowerCase();
          if (lowerErr.includes('already registered') || lowerErr.includes('already exists')) {
            setAccountMode('signin');
            setAccountConfirmPassword('');
            setAuthError('An account with this email already exists. Sign in below to start listing.');
          } else {
            setAuthError(signUpRes.error);
          }
          return;
        }

        if (signUpRes.session && signUpRes.user && isUserEmailVerified(signUpRes.user)) {
          unlockListingForVerifiedUser(signUpRes.user.email || trimmedEmail, false, {
            name: trimmedName,
            role: 'merchant',
          });
          setAccountPassword('');
          setAccountConfirmPassword('');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }

        if (signUpRes.user) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice(null);
          setAccountPassword('');
          setAccountConfirmPassword('');
          setAuthStage('verify-email');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }

        setAuthError('Unable to create your account right now. Please try again.');
      } else {
        const signInRes = await signInWithSupabase(trimmedEmail, accountPassword);
        if (signInRes.error && isEmailNotConfirmedError(signInRes.error)) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice(
            'Your email address has not been verified yet. Confirm the link in your inbox or resend a new one below.'
          );
          setAccountPassword('');
          setAuthStage('verify-email');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }
        if (signInRes.error || !signInRes.session) {
          setAuthError(signInRes.error || 'Sign-in failed. Please check your email and password.');
          return;
        }
        if (!isUserEmailVerified(signInRes.user)) {
          setPendingVerificationEmail(trimmedEmail);
          setPendingVerifyEmail(trimmedEmail);
          setVerifyNotice('Please verify your email address before listing your business.');
          setAccountPassword('');
          setAuthStage('verify-email');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }

        const meta = signInRes.user?.user_metadata || {};
        unlockListingForVerifiedUser(signInRes.user?.email || trimmedEmail, false, {
          name: typeof meta.name === 'string' ? meta.name : undefined,
          role: meta.role === 'merchant' || meta.role === 'buyer' ? meta.role : 'merchant',
        });
        setAccountPassword('');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (err: any) {
      setAuthError(err?.message || 'Unexpected error while authenticating. Please try again.');
    } finally {
      setIsAuthenticating(false);
    }
  };

  const handleSwitchAccount = async () => {
    await signOutSupabase();
    setAuthSessionEmail(null);
    setPendingVerifyEmail(null);
    setVerifyNotice(null);
    setLocalJustVerified(false);
    onDismissEmailVerified?.();
    setAccountMode('signin');
    setAccountEmail('');
    setAccountPassword('');
    setAccountConfirmPassword('');
    setAuthError(null);
    setSubmitted(false);
    setAuthStage('signup-required');
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
      setFormNotice('Please select a PNG, JPG, or WebP image file (SVG files are not permitted).');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_RAW_IMAGE_BYTES) {
      setFormNotice('Logo image must be 5MB or smaller.');
      e.target.value = '';
      return;
    }

    setFormNotice(null);
    try {
      const optimized = await compressRasterImage(file, 320, 0.82);
      setLogoFileName(file.name);
      setLogoImage(optimized);
    } catch (err: any) {
      setFormNotice(err?.message || 'Could not process logo image.');
      e.target.value = '';
    }
  };

  const handleCoverUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
      setFormNotice('Please select a PNG, JPG, or WebP image file (SVG files are not permitted).');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_RAW_IMAGE_BYTES) {
      setFormNotice('Cover image must be 5MB or smaller.');
      e.target.value = '';
      return;
    }

    setFormNotice(null);
    try {
      const optimized = await compressRasterImage(file, 1280, 0.8);
      setCoverFileName(file.name);
      setCoverImage(optimized);
    } catch (err: any) {
      setFormNotice(err?.message || 'Could not process cover image.');
      e.target.value = '';
    }
  };

  const defaultLogo = 'https://images.unsplash.com/photo-1563986768609-322da13575f3?auto=format&fit=crop&w=200&q=80';
  const defaultCover = 'https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=1200&q=80';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    setFormNotice(null);
    setAuthError(null);

    if (logoInputMode === 'url' && logoImage.trim() && !isValidHttpImageUrl(logoImage)) {
      setFormNotice('Company logo URL must start with https:// or http://.');
      return;
    }
    if (coverInputMode === 'url' && coverImage.trim() && !isValidHttpImageUrl(coverImage)) {
      setFormNotice('Company cover URL must start with https:// or http://.');
      return;
    }

    setIsSubmitting(true);

    try {
      const { user, session } = await getSupabaseSession();
      if (!session || !user?.email || !isUserEmailVerified(user)) {
        if (user?.email && !isUserEmailVerified(user)) {
          setPendingVerificationEmail(user.email);
          setPendingVerifyEmail(user.email);
          setVerifyNotice('Please verify your email address before publishing your business listing.');
          setAuthStage('verify-email');
        } else {
          setAuthSessionEmail(null);
          setAccountMode('signup');
          setAuthError('Please sign up and verify your email address before listing a business.');
          setAuthStage('signup-required');
        }
        setIsSubmitting(false);
        return;
      }

      const currentSessionEmail = user.email;

      // Generate one-time CSPRNG PIN / Security Code (hashed server-side, never stored plaintext in listing)
      const securityPin = generateRandomPin();
      setGeneratedSecurityPin(securityPin);

      const resolvedContactEmail = email.trim() || currentSessionEmail || 'contact@afritradeos.co.za';

      const newBusinessId = generateEntityId('biz-user');
      const newBusiness: BusinessListing = {
        id: newBusinessId,
        name: companyName.trim(),
        tagline: tagline.trim() || 'Commercial supplier on AfriTrade Trust',
        country: selectedCountryData.name,
        countryCode: selectedCountryData.code,
        city: city.trim() || `${selectedCountryData.name} Commercial Hub`,
        address: address.trim() || `${city.trim() || selectedCountryData.name}, ${selectedCountryData.name}`,
        gpsCoordinates: gpsCoordinates || getCountryCenter(selectedCountryData.code),
        primaryLanguage: selectedCountryData.primaryLang,
        supportedLanguages: ['en', selectedCountryData.primaryLang],
        businessType,
        industry,
        phone: phone || '+244 923 000 000',
        whatsappNumber: whatsapp || phone || '+244923000000',
        email: resolvedContactEmail,
        yearEstablished: 2021,
        employeeCount: '25-50 employees',
        verification: {
          tier: 'unverified',
          registeredEntityName: companyName.trim(),
          registrationNumber: regNumber.trim() || `REG-${newBusinessId.slice(-6).toUpperCase()}`,
          registrarAuthority: selectedCountryData.authority,
          registrationYear: 2021,
          phoneVerified: false,
          emailVerified: false,
          physicalSiteAudited: false,
          auditDate: '',
          independentCertifications: [],
          selfClaimedCertifications: [],
          suspiciousReportsCount: 0,
        },
        tradeReadiness: {
          afcftaRegistered: isAfcftaReady,
          countriesServed: [selectedCountryData.name, 'Regional Economic Community (REC)'],
          exportExperienceYears: 3,
          incoterms: ['FOB', 'CIF', 'EXW'],
          acceptedPaymentMethods: ['Trade Escrow / AfriTrade', 'Bank Wire (SWIFT)', 'Mobile Money (M-Pesa/MoMo/Multicaixa)'],
          tradeDocumentsReady: ['Certificate of Origin', 'Commercial Invoice with HS Code'],
          mainCorridors: [`${selectedCountryData.name} Regional Trade Corridor`],
        },
        products: [
          {
            id: generateEntityId('prod'),
            name: productName.trim() || 'Commercial Wholesale Goods',
            category: industry,
            description: 'Commercial wholesale listing submitted by merchant.',
            unitPriceUSD: parseFloat(productPrice) || 1.0,
            moq: productMOQ || '500 units',
            leadTimeDays: 7,
            specifications: ['Standard wholesale grade', 'AfCFTA compliant'],
            imageUrl: 'https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=600&q=80',
          },
        ],
        about: `${companyName.trim()} operates in ${city.trim() || selectedCountryData.name}, specializing in ${industry}. Listing is awaiting registry verification review.`,
        coverImage: coverImage.trim() || defaultCover,
        logoImage: logoImage.trim() || defaultLogo,
        rating: 0,
        reviewCount: 0,
        claimedByOwner: false,
        viewsCount: 1,
        whatsappClicksCount: 0,
        rfqsReceivedCount: 0,
        reviews: [],
      };

      const addResult = await onAddBusiness(newBusiness);
      if (addResult?.syncedToCloud) {
        const pinReg = await registerBusinessPin(newBusiness.id, securityPin);
        if (!pinReg.ok) {
          setFormNotice(pinReg.error || 'Listing published, but Security PIN registration could not complete.');
        }
      }
      setSubmittedBusiness(newBusiness);

      if (addResult && addResult.syncedToCloud) {
        setPublishStatus({
          syncedToCloud: true,
          realtimeBroadcasted: addResult.realtimeBroadcasted,
        });
      } else {
        setPublishStatus({
          syncedToCloud: false,
          realtimeBroadcasted: false,
          error: addResult?.error || 'Listing saved locally, but cloud sync did not complete.',
        });
      }

      setSubmitted(true);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err: any) {
      setAuthError(err?.message || 'Unexpected error during account sign-in or listing submission.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetryCloudPublish = async () => {
    if (!submittedBusiness || isRetryingSync) return;
    setIsRetryingSync(true);
    setFormNotice(null);

    try {
      const { session } = await getSupabaseSession();
      if (!session) {
        const targetEmail = (authSessionEmail || accountEmail || submittedBusiness.email || '').trim();
        if (!targetEmail || !accountPassword) {
          setFormNotice('Enter your account email and password below to sign in and complete cloud publishing.');
          setIsRetryingSync(false);
          return;
        }
        const signInRes = await signInWithSupabase(targetEmail, accountPassword);
        if (signInRes.error || !signInRes.session) {
          setFormNotice(
            signInRes.error || 'Email confirmation may still be pending. Check your inbox and try again.'
          );
          setIsRetryingSync(false);
          return;
        }
        setAuthSessionEmail(signInRes.user?.email || targetEmail);
      }

      const verifiedBiz: BusinessListing = {
        ...submittedBusiness,
      };

      const res = onRetryCloudSync
        ? await onRetryCloudSync(verifiedBiz)
        : await onAddBusiness(verifiedBiz);

      if (res && res.syncedToCloud) {
        if (generatedSecurityPin) {
          await registerBusinessPin(verifiedBiz.id, generatedSecurityPin);
        }
        setSubmittedBusiness(verifiedBiz);
        setPublishStatus({
          syncedToCloud: true,
          realtimeBroadcasted: res.realtimeBroadcasted,
        });
      } else {
        setPublishStatus({
          syncedToCloud: false,
          realtimeBroadcasted: false,
          error: (res && res.error) || 'Cloud sync retry failed. Please check your connection and try again.',
        });
      }
    } catch (err: any) {
      setFormNotice(err?.message || 'Unable to sync listing right now.');
    } finally {
      setIsRetryingSync(false);
    }
  };

  const handleCopyPin = () => {
    navigator.clipboard.writeText(generatedSecurityPin);
    setCopiedPin(true);
    setTimeout(() => setCopiedPin(false), 2500);
  };

  const showVerifiedBanner = (emailJustVerified || localJustVerified) && !submitted;

  if (!submitted && authStage === 'checking') {
    return (
      <div className="max-w-4xl mx-auto pt-2" aria-busy="true" aria-label="Checking account status">
        <div className="bg-neutral-950 rounded-3xl ring-1 ring-inset ring-neutral-900 overflow-hidden grid grid-cols-1 lg:grid-cols-12 min-h-[480px]">
          <div className="lg:col-span-5 bg-neutral-900/45 p-7 sm:p-10 space-y-6 animate-pulse">
            <div className="h-3 w-28 rounded bg-neutral-800" />
            <div className="h-7 w-56 rounded bg-neutral-800" />
            <div className="h-12 w-full rounded bg-neutral-900" />
            <div className="space-y-4 pt-4">
              <div className="h-10 w-3/4 rounded bg-neutral-900" />
              <div className="h-10 w-3/4 rounded bg-neutral-900" />
              <div className="h-10 w-3/4 rounded bg-neutral-900" />
            </div>
          </div>
          <div className="lg:col-span-7 p-7 sm:p-10 space-y-5 animate-pulse">
            <div className="h-10 w-64 rounded-xl bg-neutral-900" />
            <div className="h-6 w-48 rounded bg-neutral-800" />
            <div className="space-y-4 pt-2">
              <div className="h-11 w-full rounded-xl bg-neutral-900" />
              <div className="h-11 w-full rounded-xl bg-neutral-900" />
              <div className="h-11 w-full rounded-xl bg-neutral-900" />
              <div className="h-11 w-full rounded-xl bg-neutral-800" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!submitted && (authStage === 'signup-required' || authStage === 'verify-email')) {
    const isVerifyStep = authStage === 'verify-email' && Boolean(pendingVerifyEmail);
    const gateSteps = [
      {
        index: '01',
        title: 'Create your account',
        detail: 'Sign up with your email and a secure password.',
        status: isVerifyStep ? ('done' as const) : ('active' as const),
      },
      {
        index: '02',
        title: 'Verify your email',
        detail: 'Confirm the link sent to your inbox.',
        status: isVerifyStep ? ('verify' as const) : ('upcoming' as const),
      },
      {
        index: '03',
        title: 'Start listing',
        detail: 'Add your company details and publish live.',
        status: 'upcoming' as const,
      },
    ];

    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
        className="max-w-4xl mx-auto pt-2"
      >
        <div className="bg-neutral-950 rounded-3xl ring-1 ring-inset ring-neutral-900 overflow-hidden grid grid-cols-1 lg:grid-cols-12 items-stretch">
          {/* Left Onboarding Guide Rail */}
          <aside className="lg:col-span-5 bg-neutral-900/45 p-7 sm:p-10 flex flex-col justify-between gap-8">
            <div className="space-y-8">
              <div className="space-y-2.5">
                <p className="text-xs font-medium text-neutral-400">List your business</p>
                <h1 className="text-2xl font-bold tracking-tight text-white text-balance">
                  Start with a verified account
                </h1>
                <p className="text-sm text-neutral-400 leading-relaxed">
                  Sign up and confirm your email first. Once verified, you can complete and publish your business listing right away.
                </p>
              </div>

              <ol className="space-y-6" aria-label="Onboarding steps">
                {gateSteps.map((step) => (
                  <li key={step.index} className="flex items-start gap-3.5">
                    <div
                      className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-mono font-semibold tabular-nums shrink-0 mt-0.5 transition-colors ${
                        step.status === 'done'
                          ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-inset ring-emerald-500/30'
                          : step.status === 'verify'
                          ? 'bg-amber-400 text-black'
                          : step.status === 'active'
                          ? 'bg-white text-black'
                          : 'bg-neutral-900 text-neutral-500'
                      }`}
                    >
                      {step.status === 'done' ? <Check className="w-4 h-4" aria-hidden="true" /> : step.index}
                    </div>
                    <div className="space-y-0.5">
                      <p
                        className={`text-sm font-semibold ${
                          step.status === 'upcoming' ? 'text-neutral-500' : 'text-white'
                        }`}
                      >
                        {step.title}
                      </p>
                      <p className="text-xs text-neutral-500 leading-relaxed">{step.detail}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>

            <div className="space-y-4">
              <div className="h-px bg-neutral-800/80" />
              <p className="text-xs text-neutral-500 leading-relaxed">
                Linking every listing to a verified email ensures only you can manage your company profile and receive buyer inquiries.
              </p>
            </div>
          </aside>

          {/* Right Action Column: Sign Up / Sign In OR Verify Email */}
          <div className="lg:col-span-7 p-7 sm:p-10 flex flex-col justify-center">
            {isVerifyStep && pendingVerifyEmail ? (
              <VerifyEmailPrompt
                email={pendingVerifyEmail}
                context="list-business"
                redirectPath="/list-business"
                variant="embedded"
                initialNotice={verifyNotice || authCallbackError}
                onVerified={({ email: verifiedEmail, name: verifiedName, role: verifiedRole }) => {
                  unlockListingForVerifiedUser(verifiedEmail, true, {
                    name: verifiedName,
                    role: verifiedRole || 'merchant',
                  });
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                onGoToSignIn={(targetEmail) => {
                  setPendingVerificationEmail(null);
                  setPendingVerifyEmail(null);
                  setVerifyNotice(null);
                  setAuthError(null);
                  setAccountMode('signin');
                  setAccountEmail(targetEmail);
                  setAccountPassword('');
                  setAuthStage('signup-required');
                }}
                onChangeEmail={(targetEmail) => {
                  setPendingVerifyEmail(null);
                  setVerifyNotice(null);
                  setAuthError(null);
                  setAccountMode('signup');
                  setAccountEmail(targetEmail);
                  setAccountPassword('');
                  setAccountConfirmPassword('');
                  setAuthStage('signup-required');
                }}
              />
            ) : (
              <div className="space-y-6">
                {/* Segmented Mode Control */}
                <div
                  role="tablist"
                  aria-label="Account options"
                  className="inline-grid grid-cols-2 w-full sm:w-auto p-1 rounded-xl bg-neutral-900"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={accountMode === 'signup'}
                    onClick={() => {
                      setAccountMode('signup');
                      setAuthError(null);
                      onClearAuthCallbackError?.();
                    }}
                    className={`min-h-[40px] px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:ring-2 focus-visible:ring-white ${
                      accountMode === 'signup'
                        ? 'bg-white text-black'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    Create account
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={accountMode === 'signin'}
                    onClick={() => {
                      setAccountMode('signin');
                      setAuthError(null);
                      onClearAuthCallbackError?.();
                    }}
                    className={`min-h-[40px] px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:ring-2 focus-visible:ring-white ${
                      accountMode === 'signin'
                        ? 'bg-white text-black'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    Sign in
                  </button>
                </div>

                <div className="space-y-1.5">
                  <p className="text-xs text-neutral-500">
                    {accountMode === 'signup' ? 'Step 1 of 3 · Create account' : 'Returning account'}
                  </p>
                  <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-white text-balance">
                    {accountMode === 'signup'
                      ? 'Create your account to get started'
                      : 'Sign in to start listing'}
                  </h2>
                </div>

                {(authError || authCallbackError) && (
                  <div
                    role="alert"
                    className="rounded-xl px-4 py-3 bg-red-950/40 ring-1 ring-inset ring-red-500/30 text-red-200 text-xs leading-relaxed flex items-start gap-2.5"
                  >
                    <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{authError || authCallbackError}</span>
                  </div>
                )}

                <form onSubmit={handleGateAuthSubmit} className="space-y-4">
                  {accountMode === 'signup' && (
                    <div className="space-y-1.5">
                      <label htmlFor="gate-full-name" className="block text-xs font-medium text-neutral-300">
                        Full name
                      </label>
                      <div className="relative">
                        <User
                          className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                          aria-hidden="true"
                        />
                        <input
                          id="gate-full-name"
                          type="text"
                          required
                          autoComplete="name"
                          value={accountFullName}
                          onChange={(e) => setAccountFullName(e.target.value)}
                          placeholder="e.g. Amara Okafor"
                          className="w-full min-h-[44px] bg-neutral-900 text-white placeholder:text-neutral-600 pl-10 pr-4 py-2.5 rounded-xl text-sm focus-visible:ring-2 focus-visible:ring-white"
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label htmlFor="gate-email" className="block text-xs font-medium text-neutral-300">
                      Email address
                    </label>
                    <div className="relative">
                      <Mail
                        className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        id="gate-email"
                        type="email"
                        required
                        autoComplete="email"
                        value={accountEmail}
                        onChange={(e) => setAccountEmail(e.target.value)}
                        placeholder="you@company.com"
                        className="w-full min-h-[44px] bg-neutral-900 text-white placeholder:text-neutral-600 pl-10 pr-4 py-2.5 rounded-xl text-sm focus-visible:ring-2 focus-visible:ring-white"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="gate-password" className="block text-xs font-medium text-neutral-300">
                      {accountMode === 'signup' ? 'Password (minimum 6 characters)' : 'Password'}
                    </label>
                    <div className="relative">
                      <Lock
                        className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        id="gate-password"
                        type={showPassword ? 'text' : 'password'}
                        required
                        minLength={6}
                        autoComplete={accountMode === 'signup' ? 'new-password' : 'current-password'}
                        value={accountPassword}
                        onChange={(e) => setAccountPassword(e.target.value)}
                        placeholder={accountMode === 'signup' ? 'Create a password' : 'Enter your password'}
                        className="w-full min-h-[44px] bg-neutral-900 text-white placeholder:text-neutral-600 pl-10 pr-11 py-2.5 rounded-xl text-sm focus-visible:ring-2 focus-visible:ring-white"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-neutral-400 hover:text-white rounded-lg cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                      >
                        {showPassword ? (
                          <EyeOff className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <Eye className="w-4 h-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  {accountMode === 'signup' && (
                    <div className="space-y-1.5">
                      <label htmlFor="gate-confirm-password" className="block text-xs font-medium text-neutral-300">
                        Confirm password
                      </label>
                      <div className="relative">
                        <Lock
                          className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                          aria-hidden="true"
                        />
                        <input
                          id="gate-confirm-password"
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          value={accountConfirmPassword}
                          onChange={(e) => setAccountConfirmPassword(e.target.value)}
                          placeholder="Re-enter your password"
                          className="w-full min-h-[44px] bg-neutral-900 text-white placeholder:text-neutral-600 pl-10 pr-4 py-2.5 rounded-xl text-sm focus-visible:ring-2 focus-visible:ring-white"
                        />
                      </div>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={isAuthenticating}
                    className="w-full min-h-[44px] mt-2 px-5 py-2.5 rounded-xl bg-white text-black hover:bg-neutral-200 disabled:opacity-60 text-sm font-semibold transition-colors cursor-pointer inline-flex items-center justify-center gap-2 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-950"
                  >
                    {isAuthenticating ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>{accountMode === 'signup' ? 'Creating account...' : 'Signing in...'}</span>
                      </>
                    ) : (
                      <>
                        <span>{accountMode === 'signup' ? 'Create account' : 'Sign in to start listing'}</span>
                        <ArrowRight className="w-4 h-4" aria-hidden="true" />
                      </>
                    )}
                  </button>
                </form>

                <div className="h-px bg-neutral-900" />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500">
                  <span>
                    {accountMode === 'signup' ? 'Already have an account? ' : 'Need an account? '}
                    <button
                      type="button"
                      onClick={() => {
                        setAccountMode(accountMode === 'signup' ? 'signin' : 'signup');
                        setAuthError(null);
                        onClearAuthCallbackError?.();
                      }}
                      className="text-neutral-200 hover:text-white font-medium underline underline-offset-4 cursor-pointer"
                    >
                      {accountMode === 'signup' ? 'Sign in' : 'Create account'}
                    </button>
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigate('explore')}
                    className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                  >
                    Back to directory
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
      className="max-w-3xl mx-auto space-y-6"
    >
      {/* Page Header (Unlocked: Step 3 of 3) */}
      <div className="bg-neutral-950 rounded-2xl p-6 sm:p-8 space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
          <span className="inline-flex items-center gap-1 text-emerald-400">
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Account created</span>
          </span>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1 text-emerald-400">
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Email verified</span>
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-white font-medium">Step 3 of 3 · List your business</span>
        </div>

        <div className="space-y-1.5">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <Building2 className="w-5 h-5 text-white shrink-0" aria-hidden="true" />
            <span>{t.sellerOnboarding}</span>
          </h1>
          <p className="text-xs sm:text-sm text-neutral-400 max-w-xl leading-relaxed">
            {t.sellerOnboardingDesc}
          </p>
        </div>

        {authSessionEmail && !submitted && (
          <>
            <div className="h-px bg-neutral-900" />
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-neutral-300 min-w-0">
                <UserCheck className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  Signed in as <span className="font-mono text-white">{authSessionEmail}</span>
                </span>
                <span aria-hidden="true" className="text-neutral-700 hidden sm:inline">·</span>
                <span className="text-emerald-400 hidden sm:inline whitespace-nowrap">Verified</span>
              </div>
              <button
                type="button"
                onClick={() => void handleSwitchAccount()}
                className="text-neutral-400 hover:text-white underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Switch account
              </button>
            </div>
          </>
        )}
      </div>

      {showVerifiedBanner && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-2xl px-5 py-3.5 bg-emerald-950/35 ring-1 ring-inset ring-emerald-500/30 flex items-center justify-between gap-3 text-xs sm:text-sm text-emerald-100"
        >
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
            <span>Email verified. Your account is ready—complete the form below to list your business.</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setLocalJustVerified(false);
              onDismissEmailVerified?.();
            }}
            aria-label="Dismiss notification"
            className="p-1 text-emerald-300/80 hover:text-white rounded-lg cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {submitted ? (
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="bg-neutral-950 rounded-2xl p-6 sm:p-10 space-y-6 shadow-2xl border border-neutral-900"
        >
          <div className="w-16 h-16 rounded-2xl bg-white text-black flex items-center justify-center mx-auto shadow-xl">
            <CheckCircle2 className="w-8 h-8" />
          </div>

          <div className="text-center space-y-1.5">
            <span className="text-[10px] font-mono uppercase bg-neutral-900 text-neutral-300 px-3 py-1 rounded-full font-bold inline-block">
              {publishStatus?.syncedToCloud
                ? 'Authenticated · Live Cloud Synced'
                : 'Listing Saved Locally · Cloud Sync Pending'}
            </span>
            <h2 className="text-xl sm:text-2xl font-extrabold text-white">
              {t.businessRegisteredSuccess}
            </h2>
            <p className="text-xs sm:text-sm text-neutral-400 max-w-md mx-auto leading-relaxed">
              <strong className="text-white">{submittedBusiness?.name || companyName}</strong> has been registered with reference{' '}
              <span className="font-mono text-white font-bold">
                {submittedBusiness?.verification.registrationNumber || regNumber}
              </span>
              .
            </p>
          </div>

          {/* REAL-TIME CLOUD SAVE CONFIRMATION CARD */}
          {publishStatus?.syncedToCloud ? (
            <div className="p-5 bg-emerald-950/35 border border-emerald-500/35 rounded-2xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-emerald-300 text-xs font-bold uppercase tracking-wider">
                  <Cloud className="w-4 h-4" />
                  <span>Real-Time Cloud Save Confirmation</span>
                </div>
                <span className="inline-flex items-center gap-1.5 text-[10px] font-mono bg-emerald-500/20 text-emerald-200 px-2.5 py-0.5 rounded-full font-bold">
                  <Radio className="w-3 h-3" />
                  <span>Broadcast Live</span>
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                <div className="p-3 rounded-xl bg-black/60 border border-emerald-500/20 flex items-center gap-2.5 text-emerald-100">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Saved to Cloud Directory database</span>
                </div>
                <div className="p-3 rounded-xl bg-black/60 border border-emerald-500/20 flex items-center gap-2.5 text-emerald-100">
                  <Radio className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>
                    {publishStatus.realtimeBroadcasted
                      ? 'Broadcast live to all connected buyers'
                      : 'Queued for live directory feed'}
                  </span>
                </div>
              </div>
              {authSessionEmail && (
                <p className="text-[11px] font-mono text-emerald-200/80">
                  Authenticated Merchant Account: {authSessionEmail}
                </p>
              )}
            </div>
          ) : (
            <div className="p-5 bg-amber-950/35 border border-amber-500/40 rounded-2xl space-y-3">
              <div className="flex items-center gap-2 text-amber-300 text-xs font-bold uppercase tracking-wider">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  {publishStatus?.awaitingEmailConfirmation
                    ? 'Email Verification Required to Publish Live'
                    : 'Cloud Sync Action Required'}
                </span>
              </div>
              <p className="text-xs text-amber-100/90 leading-relaxed">
                {publishStatus?.error ||
                  'Your business is saved on this device. Complete account verification to sync it to the live cloud directory for all users.'}
              </p>

              {!authSessionEmail && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <input
                    type="email"
                    value={accountEmail}
                    onChange={(e) => setAccountEmail(e.target.value)}
                    placeholder="Account email"
                    className="w-full bg-black text-white px-3 py-2 rounded-xl text-xs border border-neutral-800 focus:outline-none focus:ring-1 focus:ring-amber-400"
                  />
                  <input
                    type="password"
                    value={accountPassword}
                    onChange={(e) => setAccountPassword(e.target.value)}
                    placeholder="Account password"
                    className="w-full bg-black text-white px-3 py-2 rounded-xl text-xs border border-neutral-800 focus:outline-none focus:ring-1 focus:ring-amber-400"
                  />
                </div>
              )}

              <button
                type="button"
                onClick={handleRetryCloudPublish}
                disabled={isRetryingSync}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-amber-400 hover:bg-amber-300 text-black font-bold text-xs rounded-xl transition-colors cursor-pointer disabled:opacity-60"
              >
                {isRetryingSync ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Syncing to Cloud...</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Sync to Cloud Now</span>
                  </>
                )}
              </button>
            </div>
          )}

          {/* ONE-TIME SECURITY PIN CREDENTIAL CARD */}
          <div className="p-5 sm:p-6 bg-black rounded-2xl border border-amber-500/40 space-y-4 shadow-xl">
            <div className="flex items-center justify-between pb-2 border-b border-neutral-900">
              <div className="flex items-center gap-2 text-amber-400 text-xs font-bold uppercase tracking-wider">
                <Lock className="w-4 h-4" />
                <span>One-Time Security PIN / Security Code</span>
              </div>
              <span className="text-[10px] font-mono bg-amber-500/10 text-amber-300 px-2.5 py-0.5 rounded-full font-bold">
                One View Only
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 py-2">
              <div className="w-full sm:w-auto text-center sm:text-left">
                <span className="text-[11px] text-neutral-400 font-mono block">Your Enterprise PIN Code</span>
                <div className="text-2xl sm:text-3xl font-mono font-extrabold tracking-widest text-white select-all mt-1">
                  {generatedSecurityPin}
                </div>
              </div>

              <button
                type="button"
                onClick={handleCopyPin}
                className="w-full sm:w-auto px-5 py-3 bg-white text-black hover:bg-neutral-200 rounded-xl font-bold text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer shadow-md shrink-0"
              >
                {copiedPin ? (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>PIN Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4" />
                    <span>Copy PIN Code</span>
                  </>
                )}
              </button>
            </div>

            {/* Warning Note */}
            <div className="p-3.5 bg-neutral-900/90 rounded-xl text-neutral-300 text-xs space-y-1.5 border border-neutral-800">
              <div className="flex items-center gap-2 text-amber-400 font-bold text-[11px]">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Action Required: Save in a Safe Folder Now</span>
              </div>
              <p className="text-[11px] text-neutral-400 leading-relaxed">
                This PIN / Security Code is visible <strong>one time only</strong>. Please copy it immediately and store it in a safe folder, password manager, or secure private document. You will need this PIN to authenticate as a merchant and manage your digital storefront.
              </p>
            </div>

            {/* Checkbox Acknowledgment */}
            <div className="pt-1 flex items-start gap-2.5 text-left">
              <input
                type="checkbox"
                id="pin-ack-check"
                checked={acknowledgedPinSaved}
                onChange={(e) => setAcknowledgedPinSaved(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-white rounded cursor-pointer"
              />
              <label htmlFor="pin-ack-check" className="text-xs text-neutral-300 cursor-pointer select-none">
                I have copied and safely saved this PIN / Security Code in a safe folder.
              </label>
            </div>
          </div>

          {formNotice && (
            <div className="p-3 rounded-xl bg-amber-950/60 border border-amber-700/40 text-amber-200 text-xs text-center">
              {formNotice}
            </div>
          )}

          <div className="pt-2 flex flex-col sm:flex-row justify-center gap-3">
            <button
              onClick={() => {
                if (!acknowledgedPinSaved && !copiedPin) {
                  setFormNotice('Please copy your Security PIN and confirm you have saved it in a safe folder.');
                  return;
                }
                setFormNotice(null);
                onNavigate('explore');
              }}
              className="bg-white text-black hover:bg-neutral-200 text-xs font-bold px-6 py-3 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-2 shadow-lg"
            >
              <span>{t.viewInDirectory}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => {
                if (!acknowledgedPinSaved && !copiedPin) {
                  setFormNotice('Please copy your Security PIN and confirm you have saved it in a safe folder.');
                  return;
                }
                setFormNotice(null);
                onNavigate('sme-hub');
              }}
              className="bg-neutral-900 text-white hover:bg-neutral-800 text-xs font-semibold px-6 py-3 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-2 border border-neutral-800"
            >
              <span>{t.manageStorefront}</span>
            </button>
          </div>
        </motion.div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Section 1: Entity Identification */}
          <div className="bg-neutral-950 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between pb-2">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-white" />
                <span>1. Official Legal Entity Details</span>
              </h3>
              <span className="text-[11px] font-mono text-neutral-500">Step 1 of 4</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block text-neutral-400 mb-1">Company Registered Name *</label>
                <input
                  type="text"
                  required
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="e.g. Benguela Cartons Industrial Lda"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Operating Country (All 54 African Nations) *</label>
                <select
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white cursor-pointer"
                >
                  {ALL_AFRICAN_COUNTRIES.map((c) => (
                    <option key={c.code} value={c.name}>
                      {c.name} ({c.region})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Official Registration Authority</label>
                <input
                  type="text"
                  disabled
                  value={selectedCountryData.authority}
                  className="w-full bg-neutral-900 text-neutral-400 px-3.5 py-2.5 rounded-xl text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Registration Number (Company ID) *</label>
                <input
                  type="text"
                  required
                  value={regNumber}
                  onChange={(e) => setRegNumber(e.target.value)}
                  placeholder="e.g. GUE-AO-2022-84920"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white font-mono"
                />
              </div>
            </div>
          </div>

          {/* Section 2: Operations & Industry */}
          <div className="bg-neutral-950 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between pb-2">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <MapPin className="w-4 h-4 text-white" />
                <span>2. Operations, City & Contacts</span>
              </h3>
              <span className="text-[11px] font-mono text-neutral-500">Step 2 of 4</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block text-neutral-400 mb-1">City / Industrial Zone *</label>
                <input
                  type="text"
                  required
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  placeholder="e.g. Luanda (Pólo Industrial de Viana)"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Business Type *</label>
                <select
                  value={businessType}
                  onChange={(e) => setBusinessType(e.target.value as BusinessType)}
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white cursor-pointer"
                >
                  <option value="manufacturer">Manufacturer / Factory</option>
                  <option value="agro_processor">Agro-Processor</option>
                  <option value="wholesaler">Wholesaler / Distributor</option>
                  <option value="exporter">Export Trade Partner</option>
                </select>
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Industry Sector *</label>
                <select
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white cursor-pointer"
                >
                  <option value="Packaging & Containers">Packaging & Containers</option>
                  <option value="Agro-Processing & Commodities">Agro-Processing & Commodities</option>
                  <option value="Renewable Energy & Solar">Renewable Energy & Solar</option>
                  <option value="Industrial & Construction Materials">Industrial & Construction Materials</option>
                  <option value="Textiles & Apparel">Textiles & Apparel</option>
                  <option value="Medical & Pharmaceuticals">Medical & Pharmaceuticals</option>
                  <option value="Logistics & Cold Chain">Logistics & Cold Chain</option>
                </select>
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">WhatsApp Commercial Number *</label>
                <input
                  type="text"
                  required
                  value={whatsapp}
                  onChange={(e) => setWhatsapp(e.target.value)}
                  placeholder="+244 923 000 000"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white font-mono"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-neutral-400 mb-1">Verified Facility Address & Map Coordinates</label>
                <PlacesAddressPicker
                  value={address}
                  countryCode={selectedCountryData.code}
                  countryName={selectedCountryData.name}
                  onChange={setAddress}
                  onSelectResolved={(res) => {
                    setAddress(res.address);
                    if (res.city && !city) setCity(res.city);
                    setGpsCoordinates({ lat: res.lat, lng: res.lng });
                  }}
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Corporate Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => handleCorporateEmailChange(e.target.value)}
                  placeholder="orders@company.co.ao"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Tagline / Brief Specialization</label>
                <input
                  type="text"
                  value={tagline}
                  onChange={(e) => setTagline(e.target.value)}
                  placeholder="e.g. Corrugated packaging & food-grade containers"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>
            </div>
          </div>

          {/* Section 3: Visual Branding & Media (Logo & Cover Image) */}
          <div className="bg-neutral-950 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between pb-2">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-white" />
                <span>3. Company Logo & Cover Image</span>
              </h3>
              <span className="text-[11px] font-mono text-neutral-500">Step 3 of 4</span>
            </div>

            <p className="text-xs text-neutral-400">
              Upload your company logo and cover banner (facility, factory floor, farm, or products) to elevate verified buyer confidence.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5 text-xs">
              {/* Company Logo Upload */}
              <div className="p-4 bg-black rounded-2xl space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5 text-neutral-400" />
                    <span>Company Logo</span>
                  </label>
                  <div className="flex items-center gap-1 text-[10px] font-mono">
                    <button
                      type="button"
                      onClick={() => setLogoInputMode('upload')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${
                        logoInputMode === 'upload' ? 'bg-white text-black font-bold' : 'text-neutral-400 hover:text-white'
                      }`}
                    >
                      Upload File
                    </button>
                    <button
                      type="button"
                      onClick={() => setLogoInputMode('url')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${
                        logoInputMode === 'url' ? 'bg-white text-black font-bold' : 'text-neutral-400 hover:text-white'
                      }`}
                    >
                      Image URL
                    </button>
                  </div>
                </div>

                {logoInputMode === 'upload' ? (
                  <div>
                    <input
                      ref={logoFileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleLogoUpload}
                      className="hidden"
                    />

                    {logoImage ? (
                      <div className="flex items-center gap-3 p-2.5 bg-neutral-900 rounded-xl">
                        <img
                          src={logoImage}
                          alt="Logo Preview"
                          className="w-14 h-14 rounded-xl object-cover bg-black shrink-0 border border-neutral-800"
                        />
                        <div className="truncate flex-1">
                          <span className="text-xs text-white font-medium truncate block">
                            {logoFileName || 'Custom Logo Uploaded'}
                          </span>
                          <span className="text-[10px] text-neutral-400 font-mono block">Image ready for listing</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setLogoImage('');
                            setLogoFileName('');
                            if (logoFileInputRef.current) logoFileInputRef.current.value = '';
                          }}
                          className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors cursor-pointer"
                          title="Remove logo"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    ) : (
                      <div
                        onClick={() => logoFileInputRef.current?.click()}
                        className="p-4 border-2 border-dashed border-neutral-800 hover:border-neutral-600 rounded-xl text-center cursor-pointer transition-colors space-y-1.5 group"
                      >
                        <Upload className="w-5 h-5 text-neutral-500 group-hover:text-white mx-auto transition-colors" />
                        <span className="text-xs text-white font-medium block">
                          Click to upload Company Logo
                        </span>
                        <span className="text-[10px] text-neutral-500 font-mono block">
                          PNG, JPG, WebP (Max 5MB, auto-optimized)
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input
                      type="url"
                      value={logoImage}
                      onChange={(e) => setLogoImage(e.target.value)}
                      placeholder="https://example.com/logo.png"
                      className="w-full bg-neutral-900 text-white px-3 py-2 rounded-xl text-xs focus:outline-none focus:ring-1 focus:ring-white font-mono"
                    />
                    {logoImage && (
                      <div className="flex items-center gap-2">
                        <img src={logoImage} alt="Logo" className="w-10 h-10 rounded-lg object-cover bg-black" />
                        <span className="text-[10px] text-neutral-400 font-mono">Live URL Preview</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Company Cover Image Upload */}
              <div className="p-4 bg-black rounded-2xl space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <ImageIcon className="w-3.5 h-3.5 text-neutral-400" />
                    <span>Company Cover Image</span>
                  </label>
                  <div className="flex items-center gap-1 text-[10px] font-mono">
                    <button
                      type="button"
                      onClick={() => setCoverInputMode('upload')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${
                        coverInputMode === 'upload' ? 'bg-white text-black font-bold' : 'text-neutral-400 hover:text-white'
                      }`}
                    >
                      Upload File
                    </button>
                    <button
                      type="button"
                      onClick={() => setCoverInputMode('url')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${
                        coverInputMode === 'url' ? 'bg-white text-black font-bold' : 'text-neutral-400 hover:text-white'
                      }`}
                    >
                      Image URL
                    </button>
                  </div>
                </div>

                {coverInputMode === 'upload' ? (
                  <div>
                    <input
                      ref={coverFileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleCoverUpload}
                      className="hidden"
                    />

                    {coverImage ? (
                      <div className="relative rounded-xl overflow-hidden group">
                        <img
                          src={coverImage}
                          alt="Cover Preview"
                          className="w-full h-24 object-cover rounded-xl"
                        />
                        <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between p-3 text-xs">
                          <span className="text-white truncate font-medium text-[11px]">
                            {coverFileName || 'Custom Cover Photo'}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setCoverImage('');
                              setCoverFileName('');
                              if (coverFileInputRef.current) coverFileInputRef.current.value = '';
                            }}
                            className="p-1.5 bg-black/80 hover:bg-black text-white rounded-lg transition-colors cursor-pointer"
                            title="Remove cover"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div
                        onClick={() => coverFileInputRef.current?.click()}
                        className="p-4 border-2 border-dashed border-neutral-800 hover:border-neutral-600 rounded-xl text-center cursor-pointer transition-colors space-y-1.5 group"
                      >
                        <Upload className="w-5 h-5 text-neutral-500 group-hover:text-white mx-auto transition-colors" />
                        <span className="text-xs text-white font-medium block">
                          Click to upload Cover Banner
                        </span>
                        <span className="text-[10px] text-neutral-500 font-mono block">
                          Facility, factory, warehouse, or products (16:9 banner)
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input
                      type="url"
                      value={coverImage}
                      onChange={(e) => setCoverImage(e.target.value)}
                      placeholder="https://example.com/cover.jpg"
                      className="w-full bg-neutral-900 text-white px-3 py-2 rounded-xl text-xs focus:outline-none focus:ring-1 focus:ring-white font-mono"
                    />
                    {coverImage && (
                      <img src={coverImage} alt="Cover" className="w-full h-16 rounded-lg object-cover" />
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Section 4: Lead Product & AfCFTA Readiness */}
          <div className="bg-neutral-950 rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between pb-2">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <FileCheck2 className="w-4 h-4 text-white" />
                <span>4. Lead Product & AfCFTA Export Capability</span>
              </h3>
              <span className="text-[11px] font-mono text-neutral-500">Step 4 of 4</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
              <div>
                <label className="block text-neutral-400 mb-1">Primary Product Name *</label>
                <input
                  type="text"
                  required
                  value={productName}
                  onChange={(e) => setProductName(e.target.value)}
                  placeholder="e.g. 5-Ply Corrugated Fish Cartons"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Unit Price ($ USD)</label>
                <input
                  type="number"
                  step="0.01"
                  value={productPrice}
                  onChange={(e) => setProductPrice(e.target.value)}
                  placeholder="0.85"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>

              <div>
                <label className="block text-neutral-400 mb-1">Minimum Order Quantity (MOQ)</label>
                <input
                  type="text"
                  value={productMOQ}
                  onChange={(e) => setProductMOQ(e.target.value)}
                  placeholder="e.g. 2,500 units"
                  className="w-full bg-black text-white px-3.5 py-2.5 rounded-xl focus:outline-none focus:ring-1 focus:ring-white"
                />
              </div>
            </div>

            <div className="pt-2 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                id="afcfta-check"
                checked={isAfcftaReady}
                onChange={(e) => setIsAfcftaReady(e.target.checked)}
                className="w-4 h-4 accent-white rounded cursor-pointer"
              />
              <label htmlFor="afcfta-check" className="text-neutral-300 cursor-pointer">
                Company produces goods qualifying for AfCFTA preferential 0% tariff clearance
              </label>
            </div>
          </div>

          {authError && (
            <div
              role="alert"
              className="p-3.5 rounded-xl bg-red-950/60 ring-1 ring-inset ring-red-700/50 text-red-200 text-xs flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{authError}</span>
            </div>
          )}

          {formNotice && (
            <div
              role="status"
              className="p-3.5 rounded-xl bg-amber-950/60 ring-1 ring-inset ring-amber-700/40 text-amber-200 text-xs"
            >
              {formNotice}
            </div>
          )}

          {/* Submit Action */}
          <div className="pt-2 flex justify-end">
            <button
              type="submit"
              disabled={isSubmitting}
              className="min-h-[44px] bg-white text-black hover:bg-neutral-200 disabled:opacity-60 text-xs sm:text-sm font-semibold px-6 py-3 rounded-xl transition-colors cursor-pointer flex items-center gap-2 shadow-lg whitespace-nowrap"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>Publishing listing...</span>
                </>
              ) : (
                <>
                  <span>Publish listing live</span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </form>
      )}
    </motion.div>
  );
};
