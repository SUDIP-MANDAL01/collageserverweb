import { useEffect, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  LayoutDashboard,
  LogOut,
  Menu,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  Settings,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { EnrollmentTokenResponse } from '@remoteshell/shared';
import { AuthView } from './components/AuthView';
import { EnrollMachineModal } from './components/EnrollMachineModal';
import { ModalDialog } from './components/ModalDialog';
import { TerminalPane } from './components/TerminalPane';
import { apiRequest, ApiError } from './lib/api';
import { useAppStore, type DeviceWithHealth, type NavSection } from './store/useAppStore';

function formatRelativeTime(iso: string | null): string {
  if (!iso) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function StatusBadge({ status }: { status: string }) {
  const styles =
    status === 'online' || status === 'active'
      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-400'
      : status === 'pending' || status === 'opening' || status === 'detached'
        ? 'border-amber-500/30 bg-amber-500/15 text-amber-300'
        : status === 'revoked' || status === 'error'
          ? 'border-red-500/30 bg-red-500/15 text-red-300'
          : 'border-[#313847] bg-[#1c2029] text-[#8b94a5]';

  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium ${styles}`}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {status}
    </span>
  );
}

export function App() {
  const {
    user,
    authChecked,
    activeNav,
    selectedDeviceId,
    devices,
    sessions,
    auditEvents,
    diagnostics,
    loadingData,
    dataError,
    terminalTabs,
    activeTabId,
    checkSession,
    logout,
    refreshAll,
    setActiveNav,
    setSelectedDeviceId,
    renameDevice,
    revokeDevice,
    rotateDeviceCredential,
    terminateSession,
    renameSession,
    openTerminalTab,
    setActiveTabId,
    closeTerminalTab,
  } = useAppStore();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [rotationResult, setRotationResult] = useState<EnrollmentTokenResponse | null>(null);
  const [renameTarget, setRenameTarget] = useState<DeviceWithHealth | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [revokeTarget, setRevokeTarget] = useState<DeviceWithHealth | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Settings form state
  const [displayName, setDisplayName] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [settingsMsg, setSettingsMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  useEffect(() => {
    if (user) {
      setDisplayName(user.displayName);
    }
  }, [user]);

  // Periodic background refresh for live machine online/offline state
  useEffect(() => {
    if (!user) return;
    const id = window.setInterval(() => {
      void refreshAll();
    }, 15_000);
    return () => window.clearInterval(id);
  }, [user, refreshAll]);

  if (!authChecked) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0c0e12] text-sm text-[#8b94a5]">
        Verifying session...
      </div>
    );
  }

  if (!user) {
    return <AuthView />;
  }

  const selectedDevice =
    devices.find((d) => d.id === selectedDeviceId) ??
    devices.find((d) => d.status !== 'revoked') ??
    devices[0] ??
    null;

  const onlineCount = devices.filter((d) => d.status === 'online').length;
  const activeSessionsCount = sessions.filter((s) => s.status !== 'closed').length;

  async function handleRenameSubmit(e: FormEvent) {
    e.preventDefault();
    if (!renameTarget) return;
    setActionError(null);
    try {
      await renameDevice(renameTarget.id, renameValue);
      setRenameTarget(null);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Rename failed');
    }
  }

  async function handleRevokeConfirm() {
    if (!revokeTarget) return;
    setActionError(null);
    try {
      await revokeDevice(revokeTarget.id);
      setRevokeTarget(null);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Revocation failed');
    }
  }

  async function handleRotateCredential(device: DeviceWithHealth) {
    setActionError(null);
    try {
      const res = await rotateDeviceCredential(device.id);
      setRotationResult(res);
      setEnrollOpen(true);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Failed to issue rotation token');
    }
  }

  async function handleProfileUpdate(e: FormEvent) {
    e.preventDefault();
    setSettingsMsg(null);
    try {
      await apiRequest('/api/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ displayName }),
      });
      await checkSession();
      setSettingsMsg({ type: 'ok', text: 'Profile updated.' });
    } catch (err) {
      setSettingsMsg({
        type: 'err',
        text: err instanceof ApiError ? err.message : 'Failed to update profile',
      });
    }
  }

  async function handlePasswordChange(e: FormEvent) {
    e.preventDefault();
    setSettingsMsg(null);
    try {
      await apiRequest('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword('');
      setNewPassword('');
      setSettingsMsg({
        type: 'ok',
        text: 'Password updated. All other active sessions were revoked.',
      });
    } catch (err) {
      setSettingsMsg({
        type: 'err',
        text: err instanceof ApiError ? err.message : 'Password change failed',
      });
    }
  }

  const navItems: { id: NavSection; label: string; icon: typeof LayoutDashboard; badge?: number }[] = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'machines', label: 'Machines', icon: Server, badge: devices.filter((d) => d.status !== 'revoked').length },
    { id: 'sessions', label: 'Terminal Sessions', icon: Cpu, badge: activeSessionsCount },
    { id: 'activity', label: 'Activity', icon: Activity },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="flex h-full bg-[#0c0e12] text-[#e6e9ef]">
      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-60 flex-col border-r border-[#262b36] bg-[#13161c] transition-transform lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-14 items-center justify-between border-b border-[#262b36] px-4">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-5 w-5 text-[#38bdf8]" />
            <span className="text-sm font-semibold tracking-tight">RemoteShell</span>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="rounded p-1 text-[#8b94a5] lg:hidden"
            aria-label="Close navigation"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav aria-label="Primary" className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveNav(item.id);
                  setMobileNavOpen(false);
                }}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[#1c222d] text-[#e6e9ef]'
                    : 'text-[#8b94a5] hover:bg-[#181c24] hover:text-[#e6e9ef]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4" />
                  {item.label}
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="font-mono rounded bg-[#262b36] px-1.5 py-0.5 text-[10px] text-[#b9c1cf]">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}

          {terminalTabs.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setActiveNav('terminal');
                setMobileNavOpen(false);
              }}
              className={`mt-3 flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                activeNav === 'terminal'
                  ? 'border-[#38bdf8]/40 bg-[#38bdf8]/10 text-[#38bdf8]'
                  : 'border-[#262b36] bg-[#0c0e12] text-[#b9c1cf] hover:border-[#38bdf8]/40'
              }`}
            >
              <span className="flex items-center gap-2">
                <Terminal className="h-4 w-4" />
                Active Console
              </span>
              <span className="font-mono rounded bg-[#1c222d] px-1.5 py-0.5 text-[10px]">
                {terminalTabs.length}
              </span>
            </button>
          )}
        </nav>

        <div className="border-t border-[#262b36] p-3">
          <div className="mb-2.5 px-2">
            <p className="truncate text-xs font-medium text-[#e6e9ef]">{user.displayName}</p>
            <p className="truncate text-[11px] text-[#8b94a5]">{user.email}</p>
          </div>
          <button
            type="button"
            onClick={() => void logout()}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-[#8b94a5] hover:bg-[#1a1e25] hover:text-[#e6e9ef]"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar */}
        <header className="flex h-14 flex-none items-center justify-between border-b border-[#262b36] bg-[#13161c] px-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="rounded p-1.5 text-[#8b94a5] hover:bg-[#1f242d] lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <h2 className="text-sm font-semibold capitalize text-[#e6e9ef]">
              {activeNav === 'terminal' ? 'Interactive Terminal' : activeNav}
            </h2>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loadingData}
              className="flex items-center gap-1.5 rounded-lg border border-[#262b36] bg-[#0c0e12] px-2.5 py-1.5 text-xs text-[#b9c1cf] hover:bg-[#1a1e25]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingData ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setRotationResult(null);
                setEnrollOpen(true);
              }}
              className="flex items-center gap-1.5 rounded-lg bg-[#38bdf8] px-3 py-1.5 text-xs font-semibold text-[#081018] hover:bg-[#60cbf9]"
            >
              <Plus className="h-3.5 w-3.5" />
              Enroll Machine
            </button>
          </div>
        </header>

        {dataError && (
          <div
            role="alert"
            className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300"
          >
            <span>{dataError}</span>
            <button type="button" onClick={() => void refreshAll()} className="underline">
              Retry
            </button>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300"
          >
            <span>{actionError}</span>
            <button type="button" onClick={() => setActionError(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Active Terminal Workspace */}
        {activeNav === 'terminal' ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {terminalTabs.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                <Terminal className="mb-3 h-8 w-8 text-[#566073]" />
                <p className="text-sm font-medium text-[#e6e9ef]">No active terminal tabs</p>
                <p className="mt-1 text-xs text-[#8b94a5]">
                  Select an online Ubuntu machine to open a shell session.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveNav('machines')}
                  className="mt-4 rounded-lg bg-[#38bdf8] px-4 py-2 text-xs font-semibold text-[#081018]"
                >
                  Browse Machines
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center border-b border-[#262b36] bg-[#13161c]">
                  <div className="rs-tablist flex-1" role="tablist" aria-label="Terminal tabs">
                    {terminalTabs.map((tab) => {
                      const selected = tab.tabId === activeTabId;
                      return (
                        <div
                          key={tab.tabId}
                          className={`rs-tab flex items-center gap-2 border-r border-[#262b36] px-3 py-2 text-xs ${
                            selected
                              ? 'bg-[#0b0d11] text-[#e6e9ef]'
                              : 'bg-[#13161c] text-[#8b94a5] hover:bg-[#191d25]'
                          }`}
                          aria-selected={selected}
                          role="tab"
                        >
                          <button
                            type="button"
                            onClick={() => setActiveTabId(tab.tabId)}
                            className="flex items-center gap-2 text-left"
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                tab.status === 'active'
                                  ? 'bg-emerald-400'
                                  : tab.status === 'connecting' || tab.status === 'detached'
                                    ? 'bg-amber-400'
                                    : 'bg-red-400'
                              }`}
                            />
                            <span className="max-w-[140px] truncate font-medium">{tab.title}</span>
                          </button>
                          {tab.sessionId && (
                            <button
                              type="button"
                              aria-label={`Rename ${tab.title}`}
                              onClick={() => {
                                const next = window.prompt('Rename terminal tab:', tab.title);
                                if (next && next.trim()) {
                                  void renameSession(tab.sessionId!, next.trim());
                                }
                              }}
                              className="rounded p-0.5 text-[#566073] hover:text-[#e6e9ef]"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`Close ${tab.title}`}
                            onClick={() => closeTerminalTab(tab.tabId)}
                            className="rounded p-0.5 text-[#566073] hover:bg-[#262b36] hover:text-[#e6e9ef]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  {selectedDevice && selectedDevice.status === 'online' && (
                    <button
                      type="button"
                      onClick={() => openTerminalTab(selectedDevice)}
                      title={`New tab on ${selectedDevice.name}`}
                      className="flex items-center gap-1 border-l border-[#262b36] px-3 py-2 text-xs text-[#38bdf8] hover:bg-[#191d25]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">New Tab</span>
                    </button>
                  )}
                </div>

                <div className="min-h-0 flex-1">
                  {terminalTabs.map((tab) => (
                    <TerminalPane key={tab.tabId} tab={tab} visible={tab.tabId === activeTabId} />
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
            {/* OVERVIEW */}
            {activeNav === 'overview' && (
              <div className="mx-auto max-w-6xl space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-xl border border-[#262b36] bg-[#13161c] p-4">
                    <p className="text-xs text-[#8b94a5]">Online Machines</p>
                    <p className="mt-1.5 text-2xl font-semibold text-[#e6e9ef]">
                      {onlineCount}{' '}
                      <span className="text-xs font-normal text-[#8b94a5]">
                        / {devices.filter((d) => d.status !== 'revoked').length}
                      </span>
                    </p>
                  </div>
                  <div className="rounded-xl border border-[#262b36] bg-[#13161c] p-4">
                    <p className="text-xs text-[#8b94a5]">Active Terminal Sessions</p>
                    <p className="mt-1.5 text-2xl font-semibold text-[#e6e9ef]">
                      {activeSessionsCount}
                    </p>
                  </div>
                  <div className="rounded-xl border border-[#262b36] bg-[#13161c] p-4">
                    <p className="text-xs text-[#8b94a5]">Reconnect Grace Window</p>
                    <p className="mt-1.5 text-2xl font-semibold text-[#e6e9ef]">
                      {diagnostics ? `${diagnostics.reconnectGraceSeconds}s` : '120s'}
                    </p>
                  </div>
                  <div className="rounded-xl border border-[#262b36] bg-[#13161c] p-4">
                    <p className="text-xs text-[#8b94a5]">Transport Protocol</p>
                    <p className="font-mono mt-1.5 text-2xl font-semibold text-[#38bdf8]">
                      v{diagnostics?.protocolVersion ?? 1} WSS
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
                  <section className="rounded-xl border border-[#262b36] bg-[#13161c] lg:col-span-2">
                    <div className="flex items-center justify-between border-b border-[#262b36] px-4 py-3">
                      <h3 className="text-sm font-semibold">Registered Machines</h3>
                      <button
                        type="button"
                        onClick={() => setActiveNav('machines')}
                        className="text-xs text-[#38bdf8] hover:underline"
                      >
                        Manage all
                      </button>
                    </div>
                    {devices.length === 0 ? (
                      <div className="p-8 text-center">
                        <Server className="mx-auto mb-2.5 h-7 w-7 text-[#566073]" />
                        <p className="text-sm font-medium">No machines enrolled yet</p>
                        <p className="mt-1 text-xs text-[#8b94a5]">
                          Enroll your Ubuntu host using a single-use token without sudo.
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setRotationResult(null);
                            setEnrollOpen(true);
                          }}
                          className="mt-4 rounded-lg bg-[#38bdf8] px-3.5 py-1.5 text-xs font-semibold text-[#081018]"
                        >
                          Enroll First Machine
                        </button>
                      </div>
                    ) : (
                      <div className="divide-y divide-[#1e232c]">
                        {devices.slice(0, 6).map((device) => (
                          <div
                            key={device.id}
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                          >
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-medium text-[#e6e9ef]">
                                  {device.name}
                                </span>
                                <StatusBadge status={device.status} />
                              </div>
                              <p className="font-mono mt-0.5 text-[11px] text-[#8b94a5]">
                                {device.hostname ?? 'unregistered'} · {device.platform ?? 'Linux'} ·
                                seen {formatRelativeTime(device.lastSeenAt)}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={device.status !== 'online'}
                              onClick={() => openTerminalTab(device)}
                              className="flex items-center gap-1.5 rounded-lg bg-[#38bdf8] px-3 py-1.5 text-xs font-semibold text-[#081018] disabled:cursor-not-allowed disabled:bg-[#262b36] disabled:text-[#8b94a5]"
                            >
                              <Terminal className="h-3.5 w-3.5" />
                              Connect
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="rounded-xl border border-[#262b36] bg-[#13161c]">
                    <div className="flex items-center justify-between border-b border-[#262b36] px-4 py-3">
                      <h3 className="text-sm font-semibold">Recent Security Events</h3>
                      <button
                        type="button"
                        onClick={() => setActiveNav('activity')}
                        className="text-xs text-[#38bdf8] hover:underline"
                      >
                        View all
                      </button>
                    </div>
                    <div className="divide-y divide-[#1e232c]">
                      {auditEvents.length === 0 ? (
                        <p className="p-6 text-center text-xs text-[#8b94a5]">No events recorded.</p>
                      ) : (
                        auditEvents.slice(0, 6).map((ev) => (
                          <div key={ev.id} className="px-4 py-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-xs text-[#e6e9ef]">{ev.eventType}</span>
                              <span className="text-[11px] text-[#8b94a5]">
                                {formatRelativeTime(ev.createdAt)}
                              </span>
                            </div>
                            {ev.ipAddress && (
                              <p className="font-mono mt-0.5 text-[11px] text-[#8b94a5]">
                                IP {ev.ipAddress}
                              </p>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                </div>
              </div>
            )}

            {/* MACHINES + DETAILS */}
            {activeNav === 'machines' && (
              <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-3">
                <div className="rounded-xl border border-[#262b36] bg-[#13161c] lg:col-span-2">
                  <div className="flex items-center justify-between border-b border-[#262b36] px-4 py-3">
                    <h3 className="text-sm font-semibold">Machines</h3>
                    <span className="text-xs text-[#8b94a5]">{devices.length} total</span>
                  </div>
                  {devices.length === 0 ? (
                    <div className="p-8 text-center">
                      <Server className="mx-auto mb-2.5 h-8 w-8 text-[#566073]" />
                      <p className="text-sm font-medium">No authorized machines</p>
                      <p className="mt-1 text-xs text-[#8b94a5]">
                        Click "Enroll Machine" to pair an Ubuntu server over outbound WSS.
                      </p>
                    </div>
                  ) : (
                    <div className="rs-table-wrapper" tabIndex={0} role="region" aria-label="Machines table">
                      <table className="rs-table rs-table-responsive">
                        <thead>
                          <tr>
                            <th>Machine</th>
                            <th>Status</th>
                            <th>Platform</th>
                            <th>Last Seen</th>
                            <th>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {devices.map((device) => (
                            <tr
                              key={device.id}
                              onClick={() => setSelectedDeviceId(device.id)}
                              className={`cursor-pointer transition-colors hover:bg-[#191d25] ${
                                selectedDevice?.id === device.id ? 'bg-[#191d25]' : ''
                              }`}
                            >
                              <td data-label="Machine">
                                <div className="font-medium text-[#e6e9ef]">{device.name}</div>
                                <div className="font-mono text-[11px] text-[#8b94a5]">
                                  {device.hostname ?? 'pending'}
                                </div>
                              </td>
                              <td data-label="Status">
                                <StatusBadge status={device.status} />
                              </td>
                              <td data-label="Platform" className="text-xs text-[#b9c1cf]">
                                {device.platform ?? '—'}
                              </td>
                              <td data-label="Last Seen" className="text-xs text-[#8b94a5]">
                                {formatRelativeTime(device.lastSeenAt)}
                              </td>
                              <td data-label="Actions">
                                <button
                                  type="button"
                                  disabled={device.status !== 'online'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openTerminalTab(device);
                                  }}
                                  className="rounded-md bg-[#38bdf8] px-2.5 py-1 text-xs font-semibold text-[#081018] disabled:cursor-not-allowed disabled:bg-[#262b36] disabled:text-[#8b94a5]"
                                >
                                  Connect
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Machine Details Panel */}
                <aside className="rounded-xl border border-[#262b36] bg-[#13161c] p-4">
                  <h3 className="mb-3 border-b border-[#262b36] pb-2.5 text-sm font-semibold">
                    Machine Details
                  </h3>
                  {!selectedDevice ? (
                    <p className="text-xs text-[#8b94a5]">Select a machine to inspect details.</p>
                  ) : (
                    <div className="space-y-4 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-base font-semibold text-[#e6e9ef]">
                          {selectedDevice.name}
                        </span>
                        <StatusBadge status={selectedDevice.status} />
                      </div>

                      <dl className="space-y-2 rounded-lg border border-[#262b36] bg-[#0c0e12] p-3">
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Device ID</dt>
                          <dd className="font-mono truncate text-[#b9c1cf]">{selectedDevice.id}</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Hostname</dt>
                          <dd className="font-mono text-[#e6e9ef]">
                            {selectedDevice.hostname ?? '—'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Platform</dt>
                          <dd className="text-[#e6e9ef]">
                            {selectedDevice.platform ?? '—'} ({selectedDevice.arch ?? '—'})
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Agent Version</dt>
                          <dd className="font-mono text-[#e6e9ef]">
                            {selectedDevice.agentVersion ?? '—'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Last Seen</dt>
                          <dd className="text-[#e6e9ef]">
                            {formatRelativeTime(selectedDevice.lastSeenAt)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[#8b94a5]">Active Sessions</dt>
                          <dd className="font-mono text-[#e6e9ef]">
                            {selectedDevice.activeSessionCount}
                          </dd>
                        </div>
                      </dl>

                      {selectedDevice.status !== 'revoked' ? (
                        <div className="space-y-2">
                          <button
                            type="button"
                            disabled={selectedDevice.status !== 'online'}
                            onClick={() => openTerminalTab(selectedDevice)}
                            className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#38bdf8] px-3 py-2 font-semibold text-[#081018] disabled:cursor-not-allowed disabled:bg-[#262b36] disabled:text-[#8b94a5]"
                          >
                            <Terminal className="h-4 w-4" />
                            {selectedDevice.status === 'online'
                              ? 'Open Interactive Terminal'
                              : 'Agent Offline'}
                          </button>

                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setRenameTarget(selectedDevice);
                                setRenameValue(selectedDevice.name);
                              }}
                              className="flex items-center justify-center gap-1.5 rounded-lg border border-[#262b36] px-2.5 py-2 text-[#b9c1cf] hover:bg-[#1a1e25]"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Rename
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRotateCredential(selectedDevice)}
                              className="flex items-center justify-center gap-1.5 rounded-lg border border-[#262b36] px-2.5 py-2 text-[#b9c1cf] hover:bg-[#1a1e25]"
                            >
                              <RotateCw className="h-3.5 w-3.5" />
                              Rotate Key
                            </button>
                          </div>

                          <button
                            type="button"
                            onClick={() => setRevokeTarget(selectedDevice)}
                            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-300 hover:bg-red-500/20"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" />
                            Revoke Device
                          </button>
                        </div>
                      ) : (
                        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-300">
                          Revoked on {new Date(selectedDevice.revokedAt!).toLocaleString()}. This
                          machine can no longer connect unless re-enrolled with a new token.
                        </div>
                      )}
                    </div>
                  )}
                </aside>
              </div>
            )}

            {/* TERMINAL SESSIONS */}
            {activeNav === 'sessions' && (
              <div className="mx-auto max-w-6xl rounded-xl border border-[#262b36] bg-[#13161c]">
                <div className="flex items-center justify-between border-b border-[#262b36] px-4 py-3">
                  <h3 className="text-sm font-semibold">Terminal Sessions</h3>
                  <span className="text-xs text-[#8b94a5]">{sessions.length} open/detached</span>
                </div>
                {sessions.length === 0 ? (
                  <div className="p-8 text-center">
                    <Cpu className="mx-auto mb-2.5 h-8 w-8 text-[#566073]" />
                    <p className="text-sm font-medium">No active terminal sessions</p>
                    <p className="mt-1 text-xs text-[#8b94a5]">
                      Connect to an online machine to start an interactive PTY session.
                    </p>
                  </div>
                ) : (
                  <div className="rs-table-wrapper" tabIndex={0} role="region" aria-label="Sessions table">
                    <table className="rs-table rs-table-responsive">
                      <thead>
                        <tr>
                          <th>Title</th>
                          <th>Machine</th>
                          <th>Status</th>
                          <th>Size</th>
                          <th>Last Activity</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sessions.map((sess) => {
                          const dev = devices.find((d) => d.id === sess.deviceId);
                          return (
                            <tr key={sess.id}>
                              <td data-label="Title" className="font-medium text-[#e6e9ef]">
                                {sess.title}
                              </td>
                              <td data-label="Machine" className="text-xs text-[#b9c1cf]">
                                {sess.deviceName}
                              </td>
                              <td data-label="Status">
                                <StatusBadge status={sess.status} />
                              </td>
                              <td data-label="Size" className="font-mono text-xs text-[#8b94a5]">
                                {sess.cols}×{sess.rows}
                              </td>
                              <td data-label="Last Activity" className="text-xs text-[#8b94a5]">
                                {formatRelativeTime(sess.lastActivityAt)}
                              </td>
                              <td data-label="Actions">
                                <div className="flex items-center gap-2">
                                  {dev && dev.status === 'online' && (
                                    <button
                                      type="button"
                                      onClick={() => openTerminalTab(dev, sess)}
                                      className="rounded bg-[#38bdf8] px-2.5 py-1 text-xs font-semibold text-[#081018]"
                                    >
                                      Attach
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void terminateSession(sess.id)}
                                    className="rounded border border-red-500/30 px-2 py-1 text-xs text-red-300 hover:bg-red-500/10"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* ACTIVITY */}
            {activeNav === 'activity' && (
              <div className="mx-auto max-w-6xl rounded-xl border border-[#262b36] bg-[#13161c]">
                <div className="flex items-center justify-between border-b border-[#262b36] px-4 py-3">
                  <h3 className="text-sm font-semibold">Security & Lifecycle Audit Log</h3>
                  <span className="text-xs text-[#8b94a5]">
                    Terminal contents and secrets are never logged
                  </span>
                </div>
                {auditEvents.length === 0 ? (
                  <p className="p-8 text-center text-xs text-[#8b94a5]">No audit events yet.</p>
                ) : (
                  <div className="rs-table-wrapper" tabIndex={0} role="region" aria-label="Audit log">
                    <table className="rs-table rs-table-responsive">
                      <thead>
                        <tr>
                          <th>Timestamp</th>
                          <th>Event</th>
                          <th>Severity</th>
                          <th>IP Address</th>
                          <th>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditEvents.map((ev) => (
                          <tr key={ev.id}>
                            <td data-label="Timestamp" className="text-xs text-[#8b94a5]">
                              {new Date(ev.createdAt).toLocaleString()}
                            </td>
                            <td data-label="Event" className="font-mono text-xs text-[#e6e9ef]">
                              {ev.eventType}
                            </td>
                            <td data-label="Severity">
                              <StatusBadge
                                status={
                                  ev.severity === 'critical'
                                    ? 'error'
                                    : ev.severity === 'warn'
                                      ? 'pending'
                                      : 'online'
                                }
                              />
                            </td>
                            <td data-label="IP Address" className="font-mono text-xs text-[#8b94a5]">
                              {ev.ipAddress ?? '—'}
                            </td>
                            <td data-label="Details" className="font-mono text-[11px] text-[#8b94a5]">
                              {Object.keys(ev.metadata).length > 0
                                ? JSON.stringify(ev.metadata)
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* SETTINGS */}
            {activeNav === 'settings' && (
              <div className="mx-auto max-w-3xl space-y-6">
                {settingsMsg && (
                  <div
                    role="status"
                    className={`rounded-lg border px-4 py-2.5 text-xs ${
                      settingsMsg.type === 'ok'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                        : 'border-red-500/30 bg-red-500/10 text-red-300'
                    }`}
                  >
                    {settingsMsg.text}
                  </div>
                )}

                <section className="rounded-xl border border-[#262b36] bg-[#13161c] p-5">
                  <h3 className="mb-4 text-sm font-semibold">Operator Profile</h3>
                  <form onSubmit={handleProfileUpdate} className="space-y-4">
                    <div>
                      <label htmlFor="settings-email" className="mb-1 block text-xs text-[#8b94a5]">
                        Account Email
                      </label>
                      <input
                        id="settings-email"
                        type="email"
                        disabled
                        value={user.email}
                        className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#8b94a5]"
                      />
                    </div>
                    <div>
                      <label htmlFor="settings-name" className="mb-1 block text-xs text-[#b9c1cf]">
                        Display Name
                      </label>
                      <input
                        id="settings-name"
                        type="text"
                        required
                        minLength={2}
                        maxLength={80}
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef] focus:border-[#38bdf8] focus:outline-none"
                      />
                    </div>
                    <button
                      type="submit"
                      className="rounded-lg bg-[#38bdf8] px-4 py-2 text-xs font-semibold text-[#081018]"
                    >
                      Save Profile
                    </button>
                  </form>
                </section>

                <section className="rounded-xl border border-[#262b36] bg-[#13161c] p-5">
                  <h3 className="mb-4 text-sm font-semibold">Change Password</h3>
                  <form onSubmit={handlePasswordChange} className="space-y-4">
                    <div>
                      <label htmlFor="cur-pw" className="mb-1 block text-xs text-[#b9c1cf]">
                        Current Password
                      </label>
                      <input
                        id="cur-pw"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef]"
                      />
                    </div>
                    <div>
                      <label htmlFor="new-pw" className="mb-1 block text-xs text-[#b9c1cf]">
                        New Password (minimum 10 characters)
                      </label>
                      <input
                        id="new-pw"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={10}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        className="w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef]"
                      />
                    </div>
                    <button
                      type="submit"
                      className="rounded-lg border border-[#262b36] bg-[#1a1e25] px-4 py-2 text-xs font-semibold text-[#e6e9ef] hover:bg-[#232833]"
                    >
                      Update Password
                    </button>
                  </form>
                </section>

                <section className="rounded-xl border border-[#262b36] bg-[#13161c] p-5">
                  <h3 className="mb-3 text-sm font-semibold">Platform Diagnostics</h3>
                  <dl className="grid grid-cols-2 gap-3 text-xs">
                    <div className="rounded-lg border border-[#262b36] bg-[#0c0e12] p-3">
                      <dt className="text-[#8b94a5]">Protocol Version</dt>
                      <dd className="font-mono mt-1 text-[#e6e9ef]">
                        v{diagnostics?.protocolVersion ?? 1}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-[#262b36] bg-[#0c0e12] p-3">
                      <dt className="text-[#8b94a5]">Backend Uptime</dt>
                      <dd className="font-mono mt-1 text-[#e6e9ef]">
                        {diagnostics ? `${diagnostics.serverUptimeSeconds}s` : '—'}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-[#262b36] bg-[#0c0e12] p-3">
                      <dt className="text-[#8b94a5]">Max WS Frame</dt>
                      <dd className="font-mono mt-1 text-[#e6e9ef]">
                        {diagnostics ? `${Math.round(diagnostics.maxWsPayloadBytes / 1024)} KiB` : '64 KiB'}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-[#262b36] bg-[#0c0e12] p-3">
                      <dt className="text-[#8b94a5]">Reconnect Grace</dt>
                      <dd className="font-mono mt-1 text-[#e6e9ef]">
                        {diagnostics ? `${diagnostics.reconnectGraceSeconds}s` : '120s'}
                      </dd>
                    </div>
                  </dl>
                </section>
              </div>
            )}
          </main>
        )}
      </div>

      {/* Modals */}
      <EnrollMachineModal
        open={enrollOpen}
        onClose={() => {
          setEnrollOpen(false);
          setRotationResult(null);
        }}
        initialEnrollment={rotationResult}
      />

      <ModalDialog
        open={Boolean(renameTarget)}
        title="Rename Machine"
        onClose={() => setRenameTarget(null)}
      >
        <form onSubmit={handleRenameSubmit} className="space-y-4">
          <div>
            <label htmlFor="rename-device-input" className="mb-1.5 block text-xs text-[#b9c1cf]">
              New machine label
            </label>
            <input
              id="rename-device-input"
              type="text"
              required
              pattern="[a-zA-Z0-9._-]{2,64}"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              autoFocus
              className="font-mono w-full rounded-lg border border-[#262b36] bg-[#0c0e12] px-3 py-2 text-sm text-[#e6e9ef]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setRenameTarget(null)}
              className="rounded-lg border border-[#262b36] px-3.5 py-2 text-xs text-[#b9c1cf]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-lg bg-[#38bdf8] px-4 py-2 text-xs font-semibold text-[#081018]"
            >
              Save Name
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(revokeTarget)}
        title="Revoke Machine Access"
        onClose={() => setRevokeTarget(null)}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 flex-none text-red-400" />
            <div>
              Revoking <strong>{revokeTarget?.name}</strong> immediately terminates any active
              terminal sessions, disconnects the Ubuntu agent, and permanently invalidates its
              credentials.
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              autoFocus
              onClick={() => setRevokeTarget(null)}
              className="rounded-lg border border-[#262b36] px-3.5 py-2 text-xs font-medium text-[#e6e9ef] hover:bg-[#1a1e25]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleRevokeConfirm()}
              className="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500"
            >
              Revoke Device
            </button>
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
