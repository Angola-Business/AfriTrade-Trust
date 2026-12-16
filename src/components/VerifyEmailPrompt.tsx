import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion } from 'motion/react';
import { Mail, RefreshCw, CheckCircle2, AlertCircle, ArrowRight, Loader2 } from 'lucide-react';
import {
  resendVerificationEmail,
  refreshSupabaseUser,
  isUserEmailVerified,
  setPendingVerificationEmail,
} from '../utils/supabaseClient';

export interface VerifyEmailPromptProps {
  email: string;
  context?: 'list-business' | 'directory';
  redirectPath?: string;
  variant?: 'embedded' | 'card';
  initialNotice?: string | null;
  onVerified: (info: { email: string; name?: string; role?: 'merchant' | 'buyer' }) => void;
  onGoToSignIn: (email: string) => void;
  onChangeEmail: (email: string) => void;
}

const RESEND_COOLDOWN_SECONDS = 60;

export const VerifyEmailPrompt: React.FC<VerifyEmailPromptProps> = ({
  email,
  context = 'list-business',
  redirectPath,
  variant = 'embedded',
  initialNotice = null,
  onVerified,
  onGoToSignIn,
  onChangeEmail,
}) => {
  const [cooldown, setCooldown] = useState<number>(0);
  const [isResending, setIsResending] = useState<boolean>(false);
  const [isChecking, setIsChecking] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'success' | 'error';
    message: string;
    showSignInHint?: boolean;
  } | null>(() => (initialNotice ? { tone: 'info', message: initialNotice } : null));

  const lastAutoCheckRef = useRef<number>(0);
  const isCheckingRef = useRef<boolean>(false);

  useEffect(() => {
    if (initialNotice) {
      setFeedback({ tone: 'info', message: initialNotice });
    }
  }, [initialNotice]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const checkVerification = useCallback(
    async (silent = false) => {
      if (isCheckingRef.current) return;
      isCheckingRef.current = true;
      if (!silent) {
        setIsChecking(true);
        setFeedback(null);
      }

      try {
        const { user, session, error } = await refreshSupabaseUser();
        if (session && user && isUserEmailVerified(user)) {
          setPendingVerificationEmail(null);
          const meta = user.user_metadata || {};
          onVerified({
            email: user.email || email,
            name: typeof meta.name === 'string' ? meta.name : undefined,
            role: meta.role === 'merchant' || meta.role === 'buyer' ? meta.role : undefined,
          });
          return;
        }

        if (!silent) {
          if (error) {
            setFeedback({
              tone: 'error',
              message: error,
            });
          } else {
            setFeedback({
              tone: 'info',
              message:
                'Email confirmation is still pending. Open the link we sent to your inbox, or sign in if you already confirmed on another device.',
              showSignInHint: true,
            });
          }
        }
      } catch {
        if (!silent) {
          setFeedback({
            tone: 'error',
            message: 'Unable to check verification status right now. Please try again.',
          });
        }
      } finally {
        isCheckingRef.current = false;
        if (!silent) {
          setIsChecking(false);
        }
      }
    },
    [email, onVerified]
  );

  // Quietly re-check when the user returns to this browser tab after clicking the link elsewhere
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoCheckRef.current < 5000) return;
      lastAutoCheckRef.current = now;
      void checkVerification(true);
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [checkVerification]);

  const handleResend = async () => {
    if (isResending || cooldown > 0) return;
    setIsResending(true);
    setFeedback(null);

    const targetPath = redirectPath || (context === 'list-business' ? '/list-business' : '/sign-in');
    const redirectUrl = typeof window !== 'undefined' ? `${window.location.origin}${targetPath}` : undefined;

    const result = await resendVerificationEmail(email, redirectUrl);
    setIsResending(false);

    if (result.ok) {
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setFeedback({
        tone: 'success',
        message: `A new verification link has been sent to ${email}.`,
      });
    } else {
      setFeedback({
        tone: 'error',
        message: result.error || 'Could not resend the verification email. Please wait a moment and try again.',
      });
    }
  };

  const finalStepText =
    context === 'list-business'
      ? 'Return here to start listing your business'
      : 'Return here to access the directory';

  const subtitleText =
    context === 'list-business'
      ? 'Open the confirmation link inside to verify your account, then start listing your business.'
      : 'Open the confirmation link inside to activate your account and sign in.';

  const content = (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
      className="space-y-7"
    >
      {/* Focal Emblem & Heading */}
      <div className="space-y-4">
        <div className="w-12 h-12 rounded-2xl bg-neutral-900 ring-1 ring-inset ring-amber-400/30 flex items-center justify-center text-amber-300">
          <Mail className="w-5 h-5" aria-hidden="true" />
        </div>

        <div className="space-y-2">
          <p className="text-xs font-medium text-amber-300">Action needed · Verify your email</p>
          <h2 className="text-2xl font-bold tracking-tight text-white text-balance">
            Check your inbox to continue
          </h2>
          <p className="text-sm text-neutral-400 leading-relaxed max-w-md">
            We sent a verification link to{' '}
            <span className="font-mono text-white font-medium break-all">{email}</span>.{' '}
            {subtitleText}
          </p>
        </div>
      </div>

      {/* Clear 3-Step Next Actions (flat tonal rhythm, no nested boxes) */}
      <div className="h-px bg-neutral-900" />
      <ol className="space-y-3.5 text-sm">
        <li className="flex items-start gap-3.5">
          <span className="font-mono text-xs tabular-nums text-neutral-500 pt-0.5 shrink-0">01</span>
          <span className="text-neutral-200">Open the verification email sent to your inbox</span>
        </li>
        <li className="flex items-start gap-3.5">
          <span className="font-mono text-xs tabular-nums text-neutral-500 pt-0.5 shrink-0">02</span>
          <span className="text-neutral-200">Select the confirmation link inside the message</span>
        </li>
        <li className="flex items-start gap-3.5">
          <span className="font-mono text-xs tabular-nums text-neutral-500 pt-0.5 shrink-0">03</span>
          <span className="text-neutral-200">{finalStepText}</span>
        </li>
      </ol>

      {/* Honest Live Feedback Slot */}
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={`rounded-xl px-4 py-3 text-xs leading-relaxed flex items-start gap-2.5 ring-1 ring-inset ${
            feedback.tone === 'success'
              ? 'bg-emerald-950/35 ring-emerald-500/30 text-emerald-200'
              : feedback.tone === 'error'
              ? 'bg-red-950/40 ring-red-500/30 text-red-200'
              : 'bg-neutral-900 ring-neutral-800 text-neutral-200'
          }`}
        >
          {feedback.tone === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertCircle
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                feedback.tone === 'error' ? 'text-red-400' : 'text-amber-300'
              }`}
              aria-hidden="true"
            />
          )}
          <div className="space-y-1.5">
            <p>{feedback.message}</p>
            {feedback.showSignInHint && (
              <button
                type="button"
                onClick={() => onGoToSignIn(email)}
                className="text-white font-semibold underline underline-offset-4 hover:text-neutral-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-white rounded"
              >
                Sign in with this email
              </button>
            )}
          </div>
        </div>
      )}

      {/* Primary & Secondary Actions */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        <button
          type="button"
          onClick={() => void checkVerification(false)}
          disabled={isChecking}
          className="min-h-[44px] px-5 py-2.5 rounded-xl bg-white text-black hover:bg-neutral-200 disabled:opacity-60 text-sm font-semibold transition-colors cursor-pointer inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-950"
        >
          {isChecking ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>Checking status...</span>
            </>
          ) : (
            <>
              <span>I&apos;ve verified my email</span>
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => void handleResend()}
          disabled={isResending || cooldown > 0}
          className="min-h-[44px] px-5 py-2.5 rounded-xl bg-neutral-900 text-white hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium transition-colors cursor-pointer inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-950"
        >
          {isResending ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>Sending...</span>
            </>
          ) : cooldown > 0 ? (
            <span className="tabular-nums">Resend in {cooldown}s</span>
          ) : (
            <>
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Resend email</span>
            </>
          )}
        </button>
      </div>

      {/* Recovery & Spam Note */}
      <div className="h-px bg-neutral-900" />
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-neutral-500">
        <p>Don&apos;t see it? Check your spam or promotions folder.</p>
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => {
              setPendingVerificationEmail(null);
              onChangeEmail(email);
            }}
            className="text-neutral-300 hover:text-white transition-colors cursor-pointer whitespace-nowrap focus-visible:ring-2 focus-visible:ring-white rounded"
          >
            Use another email
          </button>
          <span aria-hidden="true" className="text-neutral-700">·</span>
          <button
            type="button"
            onClick={() => onGoToSignIn(email)}
            className="text-neutral-300 hover:text-white transition-colors cursor-pointer whitespace-nowrap focus-visible:ring-2 focus-visible:ring-white rounded"
          >
            Sign in
          </button>
        </div>
      </div>
    </motion.div>
  );

  if (variant === 'card') {
    return (
      <div className="bg-neutral-950 rounded-3xl p-7 sm:p-9 ring-1 ring-inset ring-neutral-900">
        {content}
      </div>
    );
  }

  return content;
};
