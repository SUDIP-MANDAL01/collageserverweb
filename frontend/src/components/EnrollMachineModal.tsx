import { useState, type FormEvent } from 'react';
import { Check, Copy, KeyRound } from 'lucide-react';
import type { EnrollmentTokenResponse } from '@remoteshell/shared';
import { ApiError } from '../lib/api';
import { useAppStore } from '../store/useAppStore';
import { ModalDialog } from './ModalDialog';

interface EnrollMachineModalProps {
  open: boolean;
  onClose: () => void;
  initialEnrollment?: EnrollmentTokenResponse | null;
}

export function EnrollMachineModal({
  open,
  onClose,
  initialEnrollment = null,
}: EnrollMachineModalProps) {
  const { createEnrollmentToken, refreshAll } = useAppStore();
  const [deviceName, setDeviceName] = useState('ubuntu-lab-01');
  const [enrollment, setEnrollment] = useState<EnrollmentTokenResponse | null>(initialEnrollment);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const activeData = enrollment ?? initialEnrollment;

  async function handleGenerate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await createEnrollmentToken(deviceName);
      setEnrollment(res);
      await refreshAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to generate enrollment token');
    } finally {
      setLoading(false);
    }
  }

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setError('Clipboard copy blocked by browser; please copy manually.');
    }
  }

  function handleClose() {
    setEnrollment(null);
    setError(null);
    onClose();
  }

  return (
    <ModalDialog open={open} title="Enroll Authorized Ubuntu Machine" onClose={handleClose}>
      {!activeData ? (
        <form onSubmit={handleGenerate} className="space-y-4">
          <p className="text-xs leading-relaxed text-[#8b94a5]">
            Generate a single-use, short-lived enrollment token to register an Ubuntu machine under
            your normal Linux user account. No <code className="text-[#e6e9ef]">sudo</code> or
            inbound ports required.
          </p>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              {error}
            </div>
          )}

          <div>
            <label htmlFor="enroll-device-name" className="mb-1.5 block text-xs font-medium text-[#b9c1cf]">
              Machine label
            </label>
            <input
              id="enroll-device-name"
              type="text"
              required
              pattern="[a-zA-Z0-9._-]{2,64}"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="ubuntu-workstation"
              autoFocus
              className="font-mono w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef] focus:border-[#38bdf8] focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-[#8b94a5]">
              Letters, numbers, dots, dashes, and underscores only (2–64 chars).
            </p>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={handleClose}
              className="rounded-lg border border-[#262b36] px-3.5 py-2 text-xs font-medium text-[#b9c1cf] hover:bg-[#1a1e25]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="flex items-center gap-1.5 rounded-lg bg-[#38bdf8] px-4 py-2 text-xs font-semibold text-[#081018] hover:bg-[#60cbf9] disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {loading ? 'Generating...' : 'Generate Single-Use Token'}
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
            Single-use token for <strong>{activeData.deviceName}</strong> expires at{' '}
            {new Date(activeData.expiresAt).toLocaleTimeString()}. It becomes invalid immediately
            after one successful registration.
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium text-[#b9c1cf]">Enrollment Token</span>
              <button
                type="button"
                onClick={() => void copyText('token', activeData.token)}
                className="flex items-center gap-1 text-xs text-[#38bdf8] hover:underline"
              >
                {copiedField === 'token' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copiedField === 'token' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="font-mono overflow-x-auto rounded-lg border border-[#262b36] bg-[#0c0e12] p-2.5 text-xs text-[#e6e9ef]">
              {activeData.token}
            </pre>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium text-[#b9c1cf]">
                1. Enroll from installed user-space agent
              </span>
              <button
                type="button"
                onClick={() => void copyText('cmd', activeData.installCommand)}
                className="flex items-center gap-1 text-xs text-[#38bdf8] hover:underline"
              >
                {copiedField === 'cmd' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copiedField === 'cmd' ? 'Copied' : 'Copy command'}
              </button>
            </div>
            <pre className="font-mono overflow-x-auto rounded-lg border border-[#262b36] bg-[#0c0e12] p-2.5 text-[11px] leading-relaxed text-[#e6e9ef]">
              {activeData.installCommand}
            </pre>
          </div>

          <div className="rounded-lg border border-[#262b36] bg-[#0c0e12] p-3 text-xs text-[#8b94a5]">
            <p className="mb-1 font-medium text-[#e6e9ef]">2. Start agent without sudo:</p>
            <code className="font-mono text-[11px] text-[#38bdf8]">
              "$HOME/.remoteshell/app/scripts/start.sh"
            </code>
          </div>

          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={handleClose}
              className="rounded-lg bg-[#262b36] px-4 py-2 text-xs font-medium text-[#e6e9ef] hover:bg-[#323846]"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
