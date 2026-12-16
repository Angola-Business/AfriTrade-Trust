import React, { useState } from 'react';
import { motion } from 'motion/react';
import { ArrowLeft, Award, CheckCircle2, Upload, Loader2, AlertTriangle, MailCheck } from 'lucide-react';
import { BusinessListing, LanguageCode } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { getAuthHeaders } from '../utils/supabaseClient';

interface ClaimListingPageProps {
  business: BusinessListing;
  onBack: () => void;
  onClaimSubmitted?: (businessId: string, claimInfo?: { claimId: string; status: string }) => void;
  currentLang?: LanguageCode;
}

export const ClaimListingPage: React.FC<ClaimListingPageProps> = ({
  business,
  onBack,
  onClaimSubmitted,
  currentLang = 'en',
}) => {
  const t = TRANSLATIONS[currentLang] || TRANSLATIONS.en;
  const [claimantName, setClaimantName] = useState('');
  const [claimantRole, setClaimantRole] = useState('Managing Director');
  const [officialEmail, setOfficialEmail] = useState('');
  const [proofType, setProofType] = useState('certificate_of_incorporation');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [claimResult, setClaimResult] = useState<{
    claimId: string;
    status: 'pending_otp' | 'pending_review';
    otpDispatched: boolean;
    message: string;
  } | null>(null);

  const [otpInput, setOtpInput] = useState('');
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/claims/initiate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          businessId: business.id,
          businessName: business.name,
          claimantName: claimantName.trim(),
          claimantRole,
          officialEmail: officialEmail.trim(),
          proofType,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.claimId) {
        setSubmitError(data?.error || 'Could not submit ownership claim. Please retry.');
        return;
      }

      setClaimResult({
        claimId: data.claimId,
        status: data.status === 'pending_otp' ? 'pending_otp' : 'pending_review',
        otpDispatched: Boolean(data.otpDispatched),
        message:
          data.message ||
          `Claim ${data.claimId} has been queued for Super Admin verification.`,
      });
      onClaimSubmitted?.(business.id, { claimId: data.claimId, status: data.status });
    } catch {
      setSubmitError('Network error while contacting verification server.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimResult || !otpInput.trim() || isVerifyingOtp) return;
    setIsVerifyingOtp(true);
    setOtpError(null);

    try {
      const res = await fetch('/api/claims/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claimResult.claimId,
          otp: otpInput.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.verified) {
        setOtpError(data?.error || 'Invalid or expired OTP code.');
        return;
      }
      setClaimResult({
        ...claimResult,
        status: 'pending_review',
        message:
          data.message ||
          'Corporate email OTP verified. Your claim is now in the Super Admin review queue.',
      });
    } catch {
      setOtpError('Network error while verifying OTP.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      className="max-w-xl mx-auto space-y-6 pt-2"
    >
      <button
        onClick={onBack}
        className="flex items-center gap-2 text-xs font-semibold text-neutral-400 hover:text-white transition-colors cursor-pointer group"
      >
        <ArrowLeft className="w-4 h-4 group-hover:-translate-x-1 transition-transform" />
        <span>{t.backToProfile}</span>
      </button>

      <div className="bg-neutral-950 rounded-2xl p-6 sm:p-8 space-y-4">
        <div className="w-12 h-12 rounded-xl bg-white text-black flex items-center justify-center">
          <Award className="w-6 h-6" />
        </div>
        <p className="text-xs text-neutral-400 leading-relaxed">
          {t.claimProfileDesc}
        </p>

        <div className="bg-neutral-900/60 p-4 rounded-xl space-y-1">
          <span className="text-[10px] font-mono uppercase text-neutral-500">Claiming Profile</span>
          <p className="text-sm font-bold text-white">{business.name}</p>
          <p className="text-xs text-neutral-400 font-mono">
            {business.city}, {business.country} · {business.verification.registrarAuthority}
          </p>
        </div>

        {claimResult ? (
          <div className="bg-neutral-900/80 p-6 rounded-xl text-center space-y-4 border border-neutral-800">
            {claimResult.status === 'pending_otp' ? (
              <>
                <MailCheck className="w-10 h-10 text-amber-400 mx-auto" />
                <h3 className="text-sm font-bold text-white">Verify Corporate Email OTP</h3>
                <p className="text-xs text-neutral-300 leading-relaxed">{claimResult.message}</p>
                <p className="text-[11px] font-mono text-neutral-500">Claim Ref: {claimResult.claimId}</p>

                <form onSubmit={handleVerifyOtp} className="space-y-3 max-w-xs mx-auto pt-1">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={otpInput}
                    onChange={(e) => setOtpInput(e.target.value)}
                    placeholder="Enter 6-digit OTP"
                    required
                    className="w-full bg-black text-white text-center font-mono tracking-widest text-sm px-4 py-2.5 rounded-xl border border-neutral-800 focus:ring-1 focus:ring-white outline-none"
                  />
                  {otpError && (
                    <p className="text-xs text-rose-400 font-mono">{otpError}</p>
                  )}
                  <button
                    type="submit"
                    disabled={isVerifyingOtp}
                    className="w-full py-2.5 bg-white text-black font-bold text-xs rounded-xl hover:bg-neutral-200 disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
                  >
                    {isVerifyingOtp ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                    <span>{isVerifyingOtp ? 'Verifying OTP...' : 'Confirm OTP Code'}</span>
                  </button>
                </form>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
                <h3 className="text-sm font-bold text-white">{t.claimSubmittedSuccess}</h3>
                <p className="text-xs text-neutral-300 leading-relaxed">{claimResult.message}</p>
                <div className="inline-block px-3 py-1 rounded-full bg-black border border-neutral-800 text-[11px] font-mono text-neutral-400">
                  Reference: {claimResult.claimId} · Status: Pending Admin Approval
                </div>
                <div>
                  <button
                    onClick={onBack}
                    className="mt-2 px-4 py-2 bg-white text-black font-semibold text-xs rounded-xl hover:bg-neutral-200 cursor-pointer"
                  >
                    {t.backToProfile}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4 pt-2">
            {submitError && (
              <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-800/40 text-rose-200 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-mono uppercase text-neutral-400">Your Full Legal Name</label>
              <input
                type="text"
                value={claimantName}
                onChange={(e) => setClaimantName(e.target.value)}
                required
                placeholder="e.g. Manuel dos Santos"
                className="w-full bg-neutral-900 text-white text-xs px-3.5 py-2.5 rounded-xl placeholder-neutral-500"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-mono uppercase text-neutral-400">Executive Title</label>
                <select
                  value={claimantRole}
                  onChange={(e) => setClaimantRole(e.target.value)}
                  className="w-full bg-neutral-900 text-white text-xs px-3 py-2.5 rounded-xl cursor-pointer"
                >
                  <option value="Managing Director">Managing Director / CEO</option>
                  <option value="Head of Sales">Head of B2B Sales</option>
                  <option value="Operations Director">Operations Director</option>
                  <option value="Legal Counsel">Authorized Legal Counsel</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-mono uppercase text-neutral-400">Corporate Domain Email</label>
                <input
                  type="email"
                  value={officialEmail}
                  onChange={(e) => setOfficialEmail(e.target.value)}
                  required
                  placeholder="director@enterprise.com"
                  className="w-full bg-neutral-900 text-white text-xs px-3.5 py-2.5 rounded-xl placeholder-neutral-500"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-mono uppercase text-neutral-400">Verification Document</label>
              <select
                value={proofType}
                onChange={(e) => setProofType(e.target.value)}
                className="w-full bg-neutral-900 text-white text-xs px-3 py-2.5 rounded-xl cursor-pointer"
              >
                <option value="certificate_of_incorporation">Certificate of Commercial Incorporation / NIF</option>
                <option value="board_resolution">Power of Attorney / Board Resolution</option>
                <option value="utility_bill">Physical Facility Lease / Tax Clearance</option>
              </select>
            </div>

            <div className="p-4 rounded-xl bg-neutral-900/60 text-center space-y-2">
              <Upload className="w-5 h-5 text-neutral-400 mx-auto" />
              <p className="text-xs text-neutral-300 font-medium">Attach official document scan or PDF during Admin Verification</p>
              <p className="text-[10px] text-neutral-500 font-mono">Claims remain unverified until reviewed by AfriTrade Trust Administrators</p>
            </div>

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full py-3 bg-white text-black hover:bg-neutral-200 disabled:opacity-60 font-bold text-xs rounded-xl transition-all cursor-pointer shadow-lg flex items-center justify-center gap-2"
            >
              {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              <span>{isSubmitting ? 'Submitting Claim...' : t.claimSubmitBtn}</span>
            </button>
          </form>
        )}
      </div>
    </motion.div>
  );
};
