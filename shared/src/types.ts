import type { TerminalSessionStatus } from './protocol.js';

export type DeviceStatus = 'pending' | 'online' | 'offline' | 'revoked';

export interface UserSummary {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
}

export interface DeviceSummary {
  id: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  arch: string | null;
  agentVersion: string | null;
  status: DeviceStatus;
  lastSeenAt: string | null;
  activeSessionCount: number;
  createdAt: string;
  revokedAt: string | null;
}

export interface TerminalSessionSummary {
  id: string;
  deviceId: string;
  deviceName: string;
  title: string;
  status: TerminalSessionStatus;
  cols: number;
  rows: number;
  createdAt: string;
  lastActivityAt: string;
  closedAt: string | null;
}

export interface AuditEventSummary {
  id: string;
  eventType: string;
  severity: 'info' | 'warn' | 'critical';
  deviceId: string | null;
  sessionId: string | null;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface EnrollmentTokenResponse {
  enrollmentId: string;
  token: string;
  deviceName: string;
  expiresAt: string;
  installCommand: string;
  backendWsUrl: string;
}
