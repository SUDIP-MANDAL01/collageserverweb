import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, ShieldCheck, Terminal } from 'lucide-react';
import { apiRequest, ApiError } from '../lib/api';
import { useAppStore } from '../store/useAppStore';

type AuthMode = 'login' | 'register' | 'reset-request' | 'reset-confirm';

export function AuthView() {
  const { login, register, sessionExpiredBanner } = useAppStore();
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);

    try {
      if (mode === 'login') {
        await login(email, password);
      } else if (mode === 'register') {
        await register(email, displayName, password);
      } else if (mode === 'reset-request') {
        const res = await apiRequest<{ message: string }>('/api/v1/auth/password-reset/request', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        setInfoMessage(res.message);
        setMode('reset-confirm');
      } else {
        await apiRequest('/api/v1/auth/password-reset/confirm', {
          method: 'POST',
          body: JSON.stringify({ token: resetToken, newPassword: password }),
        });
        setInfoMessage('Password updated. You can now sign in with your new password.');
        setPassword('');
        setResetToken('');
        setMode('login');
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Unable to reach server. Check your connection and try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-full flex-col justify-center bg-[#0c0e12] px-4 py-10">
      <div className="mx-auto w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#262b36] bg-[#13161c] text-[#38bdf8]">
            <Terminal className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[#e6e9ef]">RemoteShell</h1>
            <p className="text-xs text-[#8b94a5]">Outbound-only Ubuntu terminal access</p>
          </div>
        </div>

        {sessionExpiredBanner && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
          >
            Your session expired or was revoked. Please sign in again to reconnect.
          </div>
        )}

        <div className="rounded-xl border border-[#262b36] bg-[#13161c] p-6">
          <div className="mb-5 flex items-center justify-between border-b border-[#262b36] pb-3">
            <h2 className="text-base font-medium text-[#e6e9ef]">
              {mode === 'login' && 'Sign in to console'}
              {mode === 'register' && 'Create operator account'}
              {mode === 'reset-request' && 'Request password reset'}
              {mode === 'reset-confirm' && 'Confirm password reset'}
            </h2>
            <ShieldCheck className="h-4 w-4 text-[#22c55e]" aria-hidden="true" />
          </div>

          {error && (
            <div
              role="alert"
              className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300"
            >
              {error}
            </div>
          )}

          {infoMessage && (
            <div
              role="status"
              className="mb-4 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-200"
            >
              {infoMessage}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-display-name"
                  className="mb-1.5 block text-xs font-medium text-[#b9c1cf]"
                >
                  Full name
                </label>
                <input
                  id="auth-display-name"
                  name="displayName"
                  type="text"
                  autoComplete="name"
                  required
                  minLength={2}
                  maxLength={80}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Sudip Mandal"
                  className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef] placeholder-[#566073] focus:border-[#38bdf8] focus:outline-none"
                />
              </div>
            )}

            {mode !== 'reset-confirm' && (
              <div>
                <label
                  htmlFor="auth-email"
                  className="mb-1.5 block text-xs font-medium text-[#b9c1cf]"
                >
                  Email address
                </label>
                <input
                  id="auth-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  spellCheck={false}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="operator@example.com"
                  className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef] placeholder-[#566073] focus:border-[#38bdf8] focus:outline-none"
                />
              </div>
            )}

            {mode === 'reset-confirm' && (
              <div>
                <label
                  htmlFor="auth-reset-token"
                  className="mb-1.5 block text-xs font-medium text-[#b9c1cf]"
                >
                  Reset token
                </label>
                <input
                  id="auth-reset-token"
                  name="token"
                  type="text"
                  required
                  value={resetToken}
                  onChange={(e) => setResetToken(e.target.value)}
                  placeholder="Paste reset token"
                  className="font-mono w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef] placeholder-[#566073] focus:border-[#38bdf8] focus:outline-none"
                />
              </div>
            )}

            {mode !== 'reset-request' && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    htmlFor="auth-password"
                    className="block text-xs font-medium text-[#b9c1cf]"
                  >
                    {mode === 'reset-confirm' ? 'New password' : 'Password'}
                  </label>
                  {mode === 'login' && (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setInfoMessage(null);
                        setMode('reset-request');
                      }}
                      className="text-xs text-[#38bdf8] hover:underline"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="auth-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    required
                    minLength={mode === 'login' ? 1 : 10}
                    maxLength={128}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={mode === 'login' ? 'Enter password' : 'Minimum 10 characters'}
                    className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] py-2 pr-10 pl-3 text-sm text-[#e6e9ef] placeholder-[#566073] focus:border-[#38bdf8] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 flex items-center px-3 text-[#8b94a5] hover:text-[#e6e9ef]"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#38bdf8] px-4 py-2.5 text-sm font-semibold text-[#081018] transition-colors hover:bg-[#60cbf9] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Lock className="h-4 w-4" />
              {submitting
                ? 'Authenticating...'
                : mode === 'login'
                  ? 'Sign In'
                  : mode === 'register'
                    ? 'Create Account'
                    : mode === 'reset-request'
                      ? 'Request Reset'
                      : 'Update Password'}
            </button>
          </form>

          <div className="mt-5 border-t border-[#262b36] pt-4 text-center text-xs text-[#8b94a5]">
            {mode === 'login' ? (
              <>
                Need an account?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setInfoMessage(null);
                    setMode('register');
                  }}
                  className="font-medium text-[#38bdf8] hover:underline"
                >
                  Create operator account
                </button>
              </>
            ) : (
              <>
                Already registered?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setInfoMessage(null);
                    setMode('login');
                  }}
                  className="font-medium text-[#38bdf8] hover:underline"
                >
                  Back to Sign In
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
