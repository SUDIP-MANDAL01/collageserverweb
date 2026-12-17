import { create } from 'zustand';
import type {
  AuditEventSummary,
  DeviceSummary,
  EnrollmentTokenResponse,
  TerminalSessionStatus,
  TerminalSessionSummary,
  UserSummary,
} from '@remoteshell/shared';
import { apiRequest, configureApiClient } from '../lib/api';

export type NavSection = 'overview' | 'machines' | 'sessions' | 'activity' | 'settings' | 'terminal';

export interface DeviceWithHealth extends DeviceSummary {
  health?: {
    online: boolean;
    lastHeartbeatAt: number | null;
    connectedAt: number | null;
    activeSessionCount: number;
  };
}

export interface DiagnosticsInfo {
  protocolVersion: number;
  onlineMachines: number;
  totalMachines: number;
  activeTerminalSessions: number;
  serverUptimeSeconds: number;
  maxWsPayloadBytes: number;
  reconnectGraceSeconds: number;
}

export interface TerminalTab {
  tabId: string;
  deviceId: string;
  deviceName: string;
  sessionId?: string;
  title: string;
  status: TerminalSessionStatus | 'connecting';
  latencyMs: number | null;
  errorMessage: string | null;
  reconnectNonce: number;
}

export type TerminalThemeId = 'charcoal' | 'solarized' | 'nord' | 'contrast';

export interface TerminalPrefs {
  fontFamily: string;
  fontSize: number;
  themeId: TerminalThemeId;
}

const PREFS_STORAGE_KEY = 'remoteshell_terminal_prefs_v1';

function loadInitialPrefs(): TerminalPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TerminalPrefs>;
      return {
        fontFamily: parsed.fontFamily || 'JetBrains Mono, SF Mono, Menlo, monospace',
        fontSize:
          typeof parsed.fontSize === 'number' && parsed.fontSize >= 11 && parsed.fontSize <= 22
            ? parsed.fontSize
            : 14,
        themeId: parsed.themeId || 'charcoal',
      };
    }
  } catch {
    // Ignore storage failures
  }
  return {
    fontFamily: 'JetBrains Mono, SF Mono, Menlo, monospace',
    fontSize: 14,
    themeId: 'charcoal',
  };
}

interface AppState {
  user: UserSummary | null;
  csrfToken: string | null;
  authChecked: boolean;
  sessionExpiredBanner: boolean;
  activeNav: NavSection;
  selectedDeviceId: string | null;
  devices: DeviceWithHealth[];
  sessions: TerminalSessionSummary[];
  auditEvents: AuditEventSummary[];
  diagnostics: DiagnosticsInfo | null;
  loadingData: boolean;
  dataError: string | null;
  terminalTabs: TerminalTab[];
  activeTabId: string | null;
  terminalPrefs: TerminalPrefs;

  checkSession: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, displayName: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshAll: () => Promise<void>;
  setActiveNav: (nav: NavSection) => void;
  setSelectedDeviceId: (id: string | null) => void;
  createEnrollmentToken: (deviceName: string) => Promise<EnrollmentTokenResponse>;
  renameDevice: (deviceId: string, name: string) => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;
  rotateDeviceCredential: (deviceId: string) => Promise<EnrollmentTokenResponse>;
  terminateSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;

  openTerminalTab: (device: DeviceWithHealth, existingSession?: TerminalSessionSummary) => void;
  updateTerminalTab: (tabId: string, patch: Partial<TerminalTab>) => void;
  setActiveTabId: (tabId: string) => void;
  closeTerminalTab: (tabId: string) => void;
  triggerTabReconnect: (tabId: string) => void;
  updateTerminalPrefs: (patch: Partial<TerminalPrefs>) => void;
}

export const useAppStore = create<AppState>((set, get) => {
  configureApiClient({
    getCsrfToken: () => get().csrfToken,
    onUnauthorized: () => {
      set({
        user: null,
        csrfToken: null,
        sessionExpiredBanner: true,
        terminalTabs: [],
        activeTabId: null,
      });
    },
  });

  return {
    user: null,
    csrfToken: null,
    authChecked: false,
    sessionExpiredBanner: false,
    activeNav: 'overview',
    selectedDeviceId: null,
    devices: [],
    sessions: [],
    auditEvents: [],
    diagnostics: null,
    loadingData: false,
    dataError: null,
    terminalTabs: [],
    activeTabId: null,
    terminalPrefs: loadInitialPrefs(),

    async checkSession() {
      try {
        const res = await apiRequest<{ user: UserSummary; csrfToken: string }>('/api/v1/auth/me');
        set({ user: res.user, csrfToken: res.csrfToken, authChecked: true, sessionExpiredBanner: false });
        await get().refreshAll();
      } catch {
        set({ user: null, csrfToken: null, authChecked: true });
      }
    },

    async login(email, password) {
      const res = await apiRequest<{ user: UserSummary; csrfToken: string }>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      set({ user: res.user, csrfToken: res.csrfToken, sessionExpiredBanner: false });
      await get().refreshAll();
    },

    async register(email, displayName, password) {
      const res = await apiRequest<{ user: UserSummary; csrfToken: string }>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email, displayName, password }),
      });
      set({ user: res.user, csrfToken: res.csrfToken, sessionExpiredBanner: false });
      await get().refreshAll();
    },

    async logout() {
      try {
        await apiRequest('/api/v1/auth/logout', { method: 'POST' });
      } finally {
        set({
          user: null,
          csrfToken: null,
          devices: [],
          sessions: [],
          auditEvents: [],
          diagnostics: null,
          terminalTabs: [],
          activeTabId: null,
          activeNav: 'overview',
        });
      }
    },

    async refreshAll() {
      if (!get().user) return;
      set({ loadingData: true, dataError: null });
      try {
        const [devRes, sessRes, auditRes, diagRes] = await Promise.all([
          apiRequest<{ devices: DeviceWithHealth[] }>('/api/v1/devices'),
          apiRequest<{ sessions: TerminalSessionSummary[] }>('/api/v1/sessions'),
          apiRequest<{ events: AuditEventSummary[] }>('/api/v1/audit'),
          apiRequest<{ diagnostics: DiagnosticsInfo }>('/api/v1/diagnostics'),
        ]);
        set({
          devices: devRes.devices,
          sessions: sessRes.sessions,
          auditEvents: auditRes.events,
          diagnostics: diagRes.diagnostics,
          loadingData: false,
        });
      } catch (err) {
        set({
          loadingData: false,
          dataError: err instanceof Error ? err.message : 'Failed to load workspace data',
        });
      }
    },

    setActiveNav(nav) {
      set({ activeNav: nav });
    },

    setSelectedDeviceId(id) {
      set({ selectedDeviceId: id });
    },

    async createEnrollmentToken(deviceName) {
      return apiRequest<EnrollmentTokenResponse>('/api/v1/devices/enroll-tokens', {
        method: 'POST',
        body: JSON.stringify({ deviceName }),
      });
    },

    async renameDevice(deviceId, name) {
      await apiRequest(`/api/v1/devices/${deviceId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      await get().refreshAll();
    },

    async revokeDevice(deviceId) {
      await apiRequest(`/api/v1/devices/${deviceId}/revoke`, { method: 'POST' });
      set((state) => ({
        terminalTabs: state.terminalTabs.filter((t) => t.deviceId !== deviceId),
      }));
      await get().refreshAll();
    },

    async rotateDeviceCredential(deviceId) {
      return apiRequest<EnrollmentTokenResponse>(`/api/v1/devices/${deviceId}/rotate-credential`, {
        method: 'POST',
      });
    },

    async terminateSession(sessionId) {
      await apiRequest(`/api/v1/sessions/${sessionId}/terminate`, { method: 'POST' });
      set((state) => ({
        terminalTabs: state.terminalTabs.filter((t) => t.sessionId !== sessionId),
      }));
      await get().refreshAll();
    },

    async renameSession(sessionId, title) {
      await apiRequest(`/api/v1/sessions/${sessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      });
      set((state) => ({
        terminalTabs: state.terminalTabs.map((t) =>
          t.sessionId === sessionId ? { ...t, title } : t,
        ),
      }));
      await get().refreshAll();
    },

    openTerminalTab(device, existingSession) {
      const existingTab = existingSession
        ? get().terminalTabs.find((t) => t.sessionId === existingSession.id)
        : undefined;
      if (existingTab) {
        set({ activeTabId: existingTab.tabId, activeNav: 'terminal' });
        return;
      }

      const tabId = crypto.randomUUID();
      const sameDeviceCount = get().terminalTabs.filter((t) => t.deviceId === device.id).length;
      const title = existingSession?.title ?? `${device.name} #${sameDeviceCount + 1}`;
      const newTab: TerminalTab = {
        tabId,
        deviceId: device.id,
        deviceName: device.name,
        sessionId: existingSession?.id,
        title,
        status: 'connecting',
        latencyMs: null,
        errorMessage: null,
        reconnectNonce: 0,
      };

      set((state) => ({
        terminalTabs: [...state.terminalTabs, newTab],
        activeTabId: tabId,
        activeNav: 'terminal',
      }));
    },

    updateTerminalTab(tabId, patch) {
      set((state) => ({
        terminalTabs: state.terminalTabs.map((t) => (t.tabId === tabId ? { ...t, ...patch } : t)),
      }));
    },

    setActiveTabId(tabId) {
      set({ activeTabId: tabId });
    },

    closeTerminalTab(tabId) {
      set((state) => {
        const remaining = state.terminalTabs.filter((t) => t.tabId !== tabId);
        const nextActive =
          state.activeTabId === tabId ? (remaining[remaining.length - 1]?.tabId ?? null) : state.activeTabId;
        return {
          terminalTabs: remaining,
          activeTabId: nextActive,
          activeNav: remaining.length === 0 && state.activeNav === 'terminal' ? 'machines' : state.activeNav,
        };
      });
    },

    triggerTabReconnect(tabId) {
      set((state) => ({
        terminalTabs: state.terminalTabs.map((t) =>
          t.tabId === tabId
            ? { ...t, status: 'connecting', errorMessage: null, reconnectNonce: t.reconnectNonce + 1 }
            : t,
        ),
      }));
    },

    updateTerminalPrefs(patch) {
      set((state) => {
        const next = { ...state.terminalPrefs, ...patch };
        try {
          localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // Ignore storage errors
        }
        return { terminalPrefs: next };
      });
    },
  };
});
