import { z } from 'zod';
import { PROTOCOL_LIMITS, PROTOCOL_VERSION } from './constants.js';

const versionSchema = z.literal(PROTOCOL_VERSION);
const uuidSchema = z.string().uuid();
const messageIdSchema = z.string().min(8).max(64);
const seqSchema = z.number().int().nonnegative();
const colsSchema = z.number().int().min(PROTOCOL_LIMITS.MIN_COLS).max(PROTOCOL_LIMITS.MAX_COLS);
const rowsSchema = z.number().int().min(PROTOCOL_LIMITS.MIN_ROWS).max(PROTOCOL_LIMITS.MAX_ROWS);
const encodingSchema = z.enum(['base64', 'utf8']).default('base64');

// ============================================================================
// AGENT -> BACKEND MESSAGES
// ============================================================================

export const agentRegisterMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:register'),
  id: messageIdSchema,
  deviceId: uuidSchema,
  deviceSecret: z.string().min(32).max(256),
  generationId: uuidSchema,
  agentVersion: z.string().min(1).max(32),
  hostname: z.string().min(1).max(255),
  platform: z.string().min(1).max(64),
  arch: z.string().min(1).max(32),
  nodeVersion: z.string().min(1).max(32),
  capabilities: z.array(z.string().max(64)).max(20).default(['pty']),
});

export const agentAuthenticatedMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:authenticated'),
  id: messageIdSchema,
  deviceId: uuidSchema,
  generationId: uuidSchema,
  activeSessionIds: z.array(uuidSchema).max(50),
});

export const agentHeartbeatMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:heartbeat'),
  id: messageIdSchema,
  generationId: uuidSchema,
  timestamp: z.number().int().positive(),
  activeSessionCount: z.number().int().nonnegative().max(100),
  uptimeSeconds: z.number().nonnegative(),
});

export const agentStatusMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:status'),
  id: messageIdSchema,
  generationId: uuidSchema,
  activeSessionIds: z.array(uuidSchema).max(50),
  freeMemBytes: z.number().nonnegative().optional(),
  totalMemBytes: z.number().positive().optional(),
});

export const agentTerminalReadyMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:ready'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  pid: z.number().int().positive(),
  shell: z.string().min(1).max(128),
  cols: colsSchema,
  rows: rowsSchema,
});

export const agentTerminalOutputMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:output'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  seq: seqSchema,
  data: z.string().max(PROTOCOL_LIMITS.MAX_TERMINAL_OUTPUT_CHARS),
  encoding: encodingSchema,
});

export const agentTerminalExitMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:exit'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  exitCode: z.number().int().nullable(),
  signal: z.number().int().nullable(),
});

export const agentTerminalErrorMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:error'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(512),
});

export const agentToBackendMessageSchema = z.discriminatedUnion('type', [
  agentRegisterMessageSchema,
  agentAuthenticatedMessageSchema,
  agentHeartbeatMessageSchema,
  agentStatusMessageSchema,
  agentTerminalReadyMessageSchema,
  agentTerminalOutputMessageSchema,
  agentTerminalExitMessageSchema,
  agentTerminalErrorMessageSchema,
]);

// ============================================================================
// BACKEND -> AGENT MESSAGES
// ============================================================================

export const backendAgentAuthorizedMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:authorized'),
  id: messageIdSchema,
  deviceId: uuidSchema,
  deviceName: z.string().min(1).max(128),
  generationId: uuidSchema,
  heartbeatIntervalMs: z.number().int().positive(),
  maxPayloadBytes: z.number().int().positive(),
});

export const backendAgentRevokeMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:revoke'),
  id: messageIdSchema,
  reason: z.string().min(1).max(256),
});

export const backendAgentPongMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('agent:pong'),
  id: messageIdSchema,
  timestamp: z.number().int().positive(),
  serverTime: z.number().int().positive(),
});

export const backendTerminalCreateMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:create'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  cols: colsSchema,
  rows: rowsSchema,
  shell: z.string().min(1).max(128).optional(),
});

export const backendTerminalInputMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:input'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  seq: seqSchema,
  data: z.string().max(PROTOCOL_LIMITS.MAX_TERMINAL_INPUT_CHARS),
  encoding: encodingSchema,
});

export const backendTerminalResizeMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:resize'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  cols: colsSchema,
  rows: rowsSchema,
});

export const backendTerminalCloseMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:close'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  reason: z.string().max(256).optional(),
});

export const backendTerminalReconnectMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:reconnect'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  cols: colsSchema.optional(),
  rows: rowsSchema.optional(),
});

export const backendToAgentMessageSchema = z.discriminatedUnion('type', [
  backendAgentAuthorizedMessageSchema,
  backendAgentRevokeMessageSchema,
  backendAgentPongMessageSchema,
  backendTerminalCreateMessageSchema,
  backendTerminalInputMessageSchema,
  backendTerminalResizeMessageSchema,
  backendTerminalCloseMessageSchema,
  backendTerminalReconnectMessageSchema,
]);

// ============================================================================
// BROWSER -> BACKEND MESSAGES
// ============================================================================

export const browserTerminalConnectMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:connect'),
  id: messageIdSchema,
  deviceId: uuidSchema,
  sessionId: uuidSchema.optional(),
  title: z.string().min(1).max(64).optional(),
  cols: colsSchema,
  rows: rowsSchema,
});

export const browserTerminalInputMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:input'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  seq: seqSchema,
  data: z.string().max(PROTOCOL_LIMITS.MAX_TERMINAL_INPUT_CHARS),
  encoding: encodingSchema,
});

export const browserTerminalResizeMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:resize'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  cols: colsSchema,
  rows: rowsSchema,
});

export const browserTerminalDisconnectMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:disconnect'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  closeSession: z.boolean().default(false),
});

export const browserTerminalPingMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:ping'),
  id: messageIdSchema,
  clientTime: z.number().int().positive(),
});

export const browserToBackendMessageSchema = z.discriminatedUnion('type', [
  browserTerminalConnectMessageSchema,
  browserTerminalInputMessageSchema,
  browserTerminalResizeMessageSchema,
  browserTerminalDisconnectMessageSchema,
  browserTerminalPingMessageSchema,
]);

// ============================================================================
// BACKEND -> BROWSER MESSAGES
// ============================================================================

export const terminalSessionStatusSchema = z.enum([
  'opening',
  'active',
  'detached',
  'agent_offline',
  'closed',
  'error',
]);

export const backendTerminalConnectedMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:connected'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  deviceId: uuidSchema,
  title: z.string().min(1).max(64),
  status: terminalSessionStatusSchema,
  cols: colsSchema,
  rows: rowsSchema,
  reattached: z.boolean(),
});

export const backendBrowserTerminalOutputMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:output'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  seq: seqSchema,
  data: z.string().max(PROTOCOL_LIMITS.MAX_TERMINAL_OUTPUT_CHARS),
  encoding: encodingSchema,
});

export const backendBrowserTerminalExitMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:exit'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  exitCode: z.number().int().nullable(),
  signal: z.number().int().nullable(),
});

export const backendBrowserTerminalErrorMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:error'),
  id: messageIdSchema,
  sessionId: uuidSchema.optional(),
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(512),
});

export const backendBrowserTerminalStatusMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:status'),
  id: messageIdSchema,
  sessionId: uuidSchema,
  status: terminalSessionStatusSchema,
});

export const backendBrowserPongMessageSchema = z.object({
  v: versionSchema,
  type: z.literal('terminal:pong'),
  id: messageIdSchema,
  clientTime: z.number().int().positive(),
  serverTime: z.number().int().positive(),
});

export const backendToBrowserMessageSchema = z.discriminatedUnion('type', [
  backendTerminalConnectedMessageSchema,
  backendBrowserTerminalOutputMessageSchema,
  backendBrowserTerminalExitMessageSchema,
  backendBrowserTerminalErrorMessageSchema,
  backendBrowserTerminalStatusMessageSchema,
  backendBrowserPongMessageSchema,
]);

export type AgentToBackendMessage = z.infer<typeof agentToBackendMessageSchema>;
export type BackendToAgentMessage = z.infer<typeof backendToAgentMessageSchema>;
export type BrowserToBackendMessage = z.infer<typeof browserToBackendMessageSchema>;
export type BackendToBrowserMessage = z.infer<typeof backendToBrowserMessageSchema>;
export type TerminalSessionStatus = z.infer<typeof terminalSessionStatusSchema>;
