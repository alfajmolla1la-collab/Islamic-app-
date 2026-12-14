import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, ShieldCheck, X } from 'lucide-react';

interface AdminAuthModalProps {
  open: boolean;
  needsSetup: boolean;
  onClose: () => void;
  onAuthenticated: (token: string) => void;
}

export function AdminAuthModal({
  open,
  needsSetup,
  onClose,
  onAuthenticated,
}: AdminAuthModalProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setConfirmPassword('');
    setError(null);
    setShowPassword(false);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsSetup) {
      if (password.trim().length < 6) {
        setError('Choose a password with at least 6 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password.trim()) {
      setError('Enter your admin password.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });

      const data = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !data.token) {
        setError(data.error || 'Authentication failed.');
        return;
      }

      onAuthenticated(data.token);
      onClose();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-auth-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-[#121715] border border-[#222B27] p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#1A241F] border border-[#28362F] flex items-center justify-center text-[#3DDC84] shrink-0">
              {needsSetup ? (
                <ShieldCheck className="w-5 h-5" aria-hidden="true" />
              ) : (
                <Lock className="w-5 h-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <h2 id="admin-auth-title" className="text-lg font-semibold text-[#F2F7F4]">
                {needsSetup ? 'Set Admin Password' : 'Admin Unlock'}
              </h2>
              <p className="text-xs text-[#8FA197] mt-0.5">
                {needsSetup
                  ? 'First-time setup to protect uploads and deletions.'
                  : 'Required to upload new APKs or delete existing builds.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 flex items-center justify-center rounded-xl text-[#8FA197] hover:text-[#F2F7F4] hover:bg-[#19201D] transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="admin-password" className="block text-sm font-medium text-[#C8D4CD] mb-1.5">
              {needsSetup ? 'Create password' : 'Admin password'}
            </label>
            <div className="relative">
              <input
                ref={inputRef}
                id="admin-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={needsSetup ? 'new-password' : 'current-password'}
                placeholder={needsSetup ? 'Minimum 6 characters' : 'Enter password'}
                className="w-full min-h-[44px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none px-3.5 pr-12 text-sm text-[#F2F7F4] placeholder-[#5F7067]"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[40px] min-w-[40px] flex items-center justify-center text-[#8FA197] hover:text-[#F2F7F4] cursor-pointer"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Eye className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {needsSetup && (
            <div>
              <label htmlFor="admin-confirm-password" className="block text-sm font-medium text-[#C8D4CD] mb-1.5">
                Confirm password
              </label>
              <input
                id="admin-confirm-password"
                type={showPassword ? 'text' : 'password'}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                placeholder="Re-enter password"
                className="w-full min-h-[44px] rounded-xl bg-[#0A0D0C] border border-[#222B27] focus:border-[#3DDC84] focus:outline-none px-3.5 text-sm text-[#F2F7F4] placeholder-[#5F7067]"
              />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl bg-red-950/50 border border-red-800/60 px-3.5 py-2.5 text-xs text-red-200"
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium text-[#A2B3AA] hover:text-[#F2F7F4] hover:bg-[#19201D] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="min-h-[44px] px-5 py-2 rounded-xl bg-[#3DDC84] hover:bg-[#32C875] text-[#052E16] text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Verifying...' : needsSetup ? 'Save & Unlock' : 'Unlock Admin'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
