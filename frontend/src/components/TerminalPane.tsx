import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type ITheme } from '@xterm/xterm';
import {
  ClipboardCopy,
  ClipboardPaste,
  Eraser,
  Maximize2,
  Minimize2,
  Power,
  RefreshCw,
  Unplug,
} from 'lucide-react';
import {
  ALLOWED_WEB_LINK_PROTOCOLS,
  PROTOCOL_VERSION,
  backendToBrowserMessageSchema,
  type BrowserToBackendMessage,
} from '@remoteshell/shared';
import { apiRequest } from '../lib/api';
import { useAppStore, type TerminalTab, type TerminalThemeId } from '../store/useAppStore';

const TERMINAL_THEMES: Record<TerminalThemeId, { label: string; theme: ITheme }> = {
  charcoal: {
    label: 'Charcoal Dark',
    theme: {
      background: '#0b0d11',
      foreground: '#e6e9ef',
      cursor: '#38bdf8',
      selectionBackground: '#264f78',
      black: '#1c2028',
      red: '#ef4444',
      green: '#22c55e',
      yellow: '#f59e0b',
      blue: '#38bdf8',
      magenta: '#e879f9',
      cyan: '#2dd4bf',
      white: '#e6e9ef',
    },
  },
  solarized: {
    label: 'Solarized Dark',
    theme: {
      background: '#002b36',
      foreground: '#93a1a1',
      cursor: '#2aa198',
      selectionBackground: '#073642',
    },
  },
  nord: {
    label: 'Nordic Slate',
    theme: {
      background: '#242933',
      foreground: '#eceff4',
      cursor: '#88c0d0',
      selectionBackground: '#434c5e',
    },
  },
  contrast: {
    label: 'High Contrast',
    theme: {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#00ff9d',
      selectionBackground: '#334155',
    },
  },
};

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

interface TerminalPaneProps {
  tab: TerminalTab;
  visible: boolean;
}

export function TerminalPane({ tab, visible }: TerminalPaneProps) {
  const {
    terminalPrefs,
    updateTerminalPrefs,
    updateTerminalTab,
    closeTerminalTab,
    triggerTabReconnect,
    refreshAll,
  } = useAppStore();

  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | undefined>(tab.sessionId);
  const seqRef = useRef(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copyToast, setCopyToast] = useState<string | null>(null);

  useEffect(() => {
    sessionIdRef.current = tab.sessionId;
  }, [tab.sessionId]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(document.fullscreenElement === wrapperRef.current);
      setTimeout(() => fitRef.current?.fit(), 50);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Update terminal font/theme live without tearing down session
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalPrefs.fontFamily;
    term.options.fontSize = terminalPrefs.fontSize;
    term.options.theme = TERMINAL_THEMES[terminalPrefs.themeId].theme;
    fitRef.current?.fit();
  }, [terminalPrefs]);

  // Refit whenever tab becomes visible
  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => {
      fitRef.current?.fit();
      termRef.current?.focus();
    }, 30);
    return () => clearTimeout(timer);
  }, [visible]);

  // Create xterm instance + WebSocket connection
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: terminalPrefs.fontFamily,
      fontSize: terminalPrefs.fontSize,
      theme: TERMINAL_THEMES[terminalPrefs.themeId].theme,
      scrollback: 5000,
      convertEol: false,
      allowProposedApi: false,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      try {
        const parsed = new URL(uri);
        if (!ALLOWED_WEB_LINK_PROTOCOLS.has(parsed.protocol)) {
          return;
        }
        window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
      } catch {
        // Ignore invalid URLs
      }
    });

    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    let pingInterval: number | undefined;

    function sendMsg(msg: BrowserToBackendMessage) {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    }

    const inputDisposable = term.onData((data) => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      seqRef.current += 1;
      sendMsg({
        v: PROTOCOL_VERSION,
        type: 'terminal:input',
        id: crypto.randomUUID(),
        sessionId: sid,
        seq: seqRef.current,
        data: encodeUtf8Base64(data),
        encoding: 'base64',
      });
    });

    let resizeTimer: number | undefined;
    const resizeObserver = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed) return;
        fitAddon.fit();
        const sid = sessionIdRef.current;
        if (sid && term.cols >= 10 && term.rows >= 4) {
          sendMsg({
            v: PROTOCOL_VERSION,
            type: 'terminal:resize',
            id: crypto.randomUUID(),
            sessionId: sid,
            cols: term.cols,
            rows: term.rows,
          });
        }
      }, 60);
    });
    resizeObserver.observe(container);

    async function connectWs() {
      updateTerminalTab(tab.tabId, { status: 'connecting', errorMessage: null });

      try {
        const ticketRes = await apiRequest<{ ticket: string }>('/api/v1/sessions/ws-ticket', {
          method: 'POST',
          body: JSON.stringify({
            deviceId: tab.deviceId,
            sessionId: sessionIdRef.current,
          }),
        });

        if (disposed) return;

        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${window.location.host}/ws/client?ticket=${encodeURIComponent(ticketRes.ticket)}`;
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.addEventListener('open', () => {
          if (disposed) {
            ws.close();
            return;
          }
          fitAddon.fit();
          sendMsg({
            v: PROTOCOL_VERSION,
            type: 'terminal:connect',
            id: crypto.randomUUID(),
            deviceId: tab.deviceId,
            sessionId: sessionIdRef.current,
            title: tab.title,
            cols: Math.max(10, term.cols),
            rows: Math.max(4, term.rows),
          });

          pingInterval = window.setInterval(() => {
            sendMsg({
              v: PROTOCOL_VERSION,
              type: 'terminal:ping',
              id: crypto.randomUUID(),
              clientTime: Date.now(),
            });
          }, 15_000);
        });

        ws.addEventListener('message', (event) => {
          if (disposed || typeof event.data !== 'string') return;
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(event.data);
          } catch {
            return;
          }
          const result = backendToBrowserMessageSchema.safeParse(parsedJson);
          if (!result.success) return;

          const msg = result.data;
          switch (msg.type) {
            case 'terminal:connected':
              sessionIdRef.current = msg.sessionId;
              updateTerminalTab(tab.tabId, {
                sessionId: msg.sessionId,
                status: msg.status,
                title: msg.title,
                errorMessage: null,
              });
              if (msg.reattached) {
                term.reset();
              }
              term.focus();
              void refreshAll();
              break;
            case 'terminal:output':
              if (msg.encoding === 'base64') {
                term.write(decodeBase64ToBytes(msg.data));
              } else {
                term.write(msg.data);
              }
              break;
            case 'terminal:status':
              updateTerminalTab(tab.tabId, { status: msg.status });
              break;
            case 'terminal:exit':
              term.writeln(
                `\r\n\x1b[33m[Process exited with code ${msg.exitCode ?? 'null'}]\x1b[0m`,
              );
              updateTerminalTab(tab.tabId, { status: 'closed' });
              void refreshAll();
              break;
            case 'terminal:error':
              updateTerminalTab(tab.tabId, { status: 'error', errorMessage: msg.message });
              term.writeln(`\r\n\x1b[31m[Error: ${msg.message}]\x1b[0m`);
              break;
            case 'terminal:pong':
              updateTerminalTab(tab.tabId, {
                latencyMs: Math.max(1, Date.now() - msg.clientTime),
              });
              break;
          }
        });

        ws.addEventListener('close', (ev) => {
          if (pingInterval) window.clearInterval(pingInterval);
          if (disposed) return;
          const current = useAppStore.getState().terminalTabs.find((t) => t.tabId === tab.tabId);
          if (current && current.status !== 'closed' && current.status !== 'error') {
            updateTerminalTab(tab.tabId, {
              status: 'detached',
              errorMessage: ev.reason || 'WebSocket connection closed (session retained during grace window)',
            });
          }
        });

        ws.addEventListener('error', () => {
          if (disposed) return;
          updateTerminalTab(tab.tabId, {
            status: 'error',
            errorMessage: 'WebSocket transport error',
          });
        });
      } catch (err) {
        if (disposed) return;
        updateTerminalTab(tab.tabId, {
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Failed to open terminal',
        });
      }
    }

    void connectWs();

    return () => {
      disposed = true;
      if (pingInterval) window.clearInterval(pingInterval);
      window.clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      inputDisposable.dispose();
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.close(1000, 'Component unmounted');
      }
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Reconnect cleanly when reconnectNonce increments
  }, [tab.tabId, tab.reconnectNonce]);

  function sendQuickInput(seqStr: string) {
    const sid = sessionIdRef.current;
    const ws = wsRef.current;
    if (!sid || !ws || ws.readyState !== WebSocket.OPEN) return;
    seqRef.current += 1;
    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'terminal:input',
        id: crypto.randomUUID(),
        sessionId: sid,
        seq: seqRef.current,
        data: encodeUtf8Base64(seqStr),
        encoding: 'base64',
      }),
    );
    termRef.current?.focus();
  }

  async function handleCopy() {
    const sel = termRef.current?.getSelection();
    if (!sel) {
      setCopyToast('Select text first');
      setTimeout(() => setCopyToast(null), 1500);
      return;
    }
    try {
      await navigator.clipboard.writeText(sel);
      setCopyToast('Copied');
      setTimeout(() => setCopyToast(null), 1500);
    } catch {
      setCopyToast('Clipboard blocked');
      setTimeout(() => setCopyToast(null), 1500);
    }
  }

  async function handlePaste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendQuickInput(text);
    } catch {
      setCopyToast('Paste blocked');
      setTimeout(() => setCopyToast(null), 1500);
    }
  }

  function handleDetach() {
    const sid = sessionIdRef.current;
    const ws = wsRef.current;
    if (sid && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: 'terminal:disconnect',
          id: crypto.randomUUID(),
          sessionId: sid,
          closeSession: false,
        }),
      );
      ws.close(1000, 'Detached by user');
    }
    updateTerminalTab(tab.tabId, { status: 'detached' });
  }

  function handleTerminate() {
    const sid = sessionIdRef.current;
    const ws = wsRef.current;
    if (sid && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: 'terminal:disconnect',
          id: crypto.randomUUID(),
          sessionId: sid,
          closeSession: true,
        }),
      );
    }
    closeTerminalTab(tab.tabId);
    void refreshAll();
  }

  async function toggleFullscreen() {
    const el = wrapperRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      await document.exitFullscreen();
    } else if (el.requestFullscreen) {
      await el.requestFullscreen();
    }
  }

  const statusColor =
    tab.status === 'active'
      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
      : tab.status === 'connecting' || tab.status === 'opening' || tab.status === 'detached'
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
        : 'bg-red-500/15 text-red-300 border-red-500/30';

  return (
    <div
      ref={wrapperRef}
      className={`${visible ? 'flex' : 'hidden'} h-full flex-col bg-[#0b0d11]`}
    >
      {/* Terminal Control Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#262b36] bg-[#13161c] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-medium ${statusColor}`}>
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            {tab.status}
          </span>
          {tab.latencyMs !== null && (
            <span className="font-mono text-[11px] text-[#8b94a5]">{tab.latencyMs}ms RTT</span>
          )}
          {copyToast && <span className="text-[11px] text-[#38bdf8]">{copyToast}</span>}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="Terminal font family"
            value={terminalPrefs.fontFamily}
            onChange={(e) => updateTerminalPrefs({ fontFamily: e.target.value })}
            className="rounded border border-[#262b36] bg-[#0c0e12] px-2 py-1 text-[11px] text-[#e6e9ef]"
          >
            <option value="JetBrains Mono, SF Mono, Menlo, monospace">JetBrains / SF Mono</option>
            <option value="Fira Code, Menlo, Consolas, monospace">Fira / Menlo</option>
            <option value="ui-monospace, SFMono-Regular, monospace">System Mono</option>
          </select>

          <div className="flex items-center rounded border border-[#262b36] bg-[#0c0e12]">
            <button
              type="button"
              aria-label="Decrease font size"
              onClick={() =>
                updateTerminalPrefs({ fontSize: Math.max(11, terminalPrefs.fontSize - 1) })
              }
              className="px-2 py-1 text-[#b9c1cf] hover:text-white"
            >
              A-
            </button>
            <span className="font-mono px-1.5 text-[11px] text-[#8b94a5]">
              {terminalPrefs.fontSize}px
            </span>
            <button
              type="button"
              aria-label="Increase font size"
              onClick={() =>
                updateTerminalPrefs({ fontSize: Math.min(22, terminalPrefs.fontSize + 1) })
              }
              className="px-2 py-1 text-[#b9c1cf] hover:text-white"
            >
              A+
            </button>
          </div>

          <select
            aria-label="Terminal color theme"
            value={terminalPrefs.themeId}
            onChange={(e) => updateTerminalPrefs({ themeId: e.target.value as TerminalThemeId })}
            className="rounded border border-[#262b36] bg-[#0c0e12] px-2 py-1 text-[11px] text-[#e6e9ef]"
          >
            {Object.entries(TERMINAL_THEMES).map(([id, item]) => (
              <option key={id} value={id}>
                {item.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => void handleCopy()}
            title="Copy selection"
            className="rounded border border-[#262b36] p-1.5 text-[#b9c1cf] hover:bg-[#1f242d] hover:text-white"
          >
            <ClipboardCopy className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handlePaste()}
            title="Paste clipboard"
            className="rounded border border-[#262b36] p-1.5 text-[#b9c1cf] hover:bg-[#1f242d] hover:text-white"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => termRef.current?.clear()}
            title="Clear screen"
            className="rounded border border-[#262b36] p-1.5 text-[#b9c1cf] hover:bg-[#1f242d] hover:text-white"
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            className="rounded border border-[#262b36] p-1.5 text-[#b9c1cf] hover:bg-[#1f242d] hover:text-white"
          >
            {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>

          {tab.status === 'active' ? (
            <button
              type="button"
              onClick={handleDetach}
              title="Detach browser (keeps PTY alive during grace period)"
              className="flex items-center gap-1 rounded border border-[#262b36] px-2 py-1 text-[11px] text-[#b9c1cf] hover:bg-[#1f242d] hover:text-white"
            >
              <Unplug className="h-3.5 w-3.5" />
              Detach
            </button>
          ) : (
            <button
              type="button"
              onClick={() => triggerTabReconnect(tab.tabId)}
              className="flex items-center gap-1 rounded bg-[#38bdf8] px-2.5 py-1 text-[11px] font-semibold text-[#081018] hover:bg-[#60cbf9]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reconnect
            </button>
          )}

          <button
            type="button"
            onClick={handleTerminate}
            title="Terminate shell session"
            className="flex items-center gap-1 rounded border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/20"
          >
            <Power className="h-3.5 w-3.5" />
            End
          </button>
        </div>
      </div>

      {tab.errorMessage && (
        <div className="flex items-center justify-between border-b border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
          <span>{tab.errorMessage}</span>
          <button
            type="button"
            onClick={() => triggerTabReconnect(tab.tabId)}
            className="font-medium text-[#38bdf8] hover:underline"
          >
            Retry connection
          </button>
        </div>
      )}

      {/* xterm.js Canvas */}
      <div className="min-h-0 flex-1 p-2">
        <div ref={containerRef} className="h-full w-full" />
      </div>

      {/* Mobile / Touch Quick Keys */}
      <div className="flex items-center gap-1.5 overflow-x-auto border-t border-[#262b36] bg-[#13161c] px-2.5 py-1.5 md:hidden">
        {[
          { label: 'Esc', seq: '\x1b' },
          { label: 'Tab', seq: '\t' },
          { label: 'Ctrl+C', seq: '\x03' },
          { label: 'Ctrl+D', seq: '\x04' },
          { label: 'Ctrl+L', seq: '\x0c' },
          { label: '↑', seq: '\x1b[A' },
          { label: '↓', seq: '\x1b[B' },
          { label: '←', seq: '\x1b[D' },
          { label: '→', seq: '\x1b[C' },
        ].map((key) => (
          <button
            key={key.label}
            type="button"
            onClick={() => sendQuickInput(key.seq)}
            className="font-mono flex-none rounded border border-[#262b36] bg-[#0c0e12] px-2.5 py-1 text-xs text-[#e6e9ef] active:bg-[#262b36]"
          >
            {key.label}
          </button>
        ))}
      </div>
    </div>
  );
}
