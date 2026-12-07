// ============================================================
// AI Relay Admin — Local Relay Management Page
// ============================================================

'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApiUrl } from '../lib/api-url';

interface Device {
  id: string;
  name: string;
  platform: string;
  status: string;
  last_heartbeat: number;
}

const panelStyle: React.CSSProperties = {
  background: 'rgba(30, 41, 59, 0.5)',
  border: '1px solid rgba(255, 255, 255, 0.09)',
  borderRadius: '14px',
  padding: '1.5rem',
  marginBottom: '1.5rem',
  boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
};

const codePillStyle: React.CSSProperties = {
  background: 'rgba(0, 0, 0, 0.45)',
  border: '1px solid rgba(255, 255, 255, 0.1)',
  borderRadius: '6px',
  padding: '0.2rem 0.5rem',
  color: '#93c5fd',
  fontSize: '0.85rem',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
};

export default function LocalRelayConsole({ isDemoRoute = false }: { isDemoRoute?: boolean }) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [adminKey, setAdminKey] = useState(isDemoRoute ? 'demo-readonly' : '');
  const [keyInput, setKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [demoMode, setDemoMode] = useState(isDemoRoute);
  const [origin, setOrigin] = useState('https://your-relay.example.com');
  const [connectCmd, setConnectCmd] = useState<string | null>(null);
  const [connectExpiresIn, setConnectExpiresIn] = useState<number>(600);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const handleGenerateConnectCode = async () => {
    if (demoMode) {
      setConnectCmd(`npx @moyutech/airelay connect ${origin} --code AR-DEMO-2026`);
      setConnectExpiresIn(600);
      setCodeError(null);
      return;
    }
    setGeneratingCode(true);
    setCodeError(null);
    setCopiedCmd(false);
    try {
      const res = await fetch('/api/local/devices/connect-code', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminKey}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error?.message || `HTTP ${res.status}`);
      }
      setConnectCmd(data.command);
      setConnectExpiresIn(data.expires_in || 600);
    } catch (err) {
      setCodeError(err instanceof Error ? err.message : 'Failed to generate connect code');
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleCopyConnectCmd = async () => {
    if (!connectCmd) return;
    try {
      await navigator.clipboard.writeText(connectCmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Clipboard blocked
    }
  };

  useEffect(() => {
    setOrigin(window.location.origin);
    if (isDemoRoute) {
      setDemoMode(true);
      setAdminKey('demo-readonly');
      return;
    }
    const saved = localStorage.getItem('airelay_admin_key') || '';
    if (saved) {
      setAdminKey(saved);
      setKeyInput(saved);
    }
  }, [isDemoRoute]);

  const fetchDevices = useCallback(async (tokenToUse: string) => {
    if (!tokenToUse) return;
    try {
      const res = await fetch(adminApiUrl('/api/local/devices', isDemoRoute), {
        headers: { Authorization: `Bearer ${tokenToUse}` },
        cache: 'no-store',
      });
      if (res.status === 503) {
        setAuthenticated(false);
        setAuthError('Server auth is not configured. Set RELAY_API_KEY or RELAY_ADMIN_KEY first.');
        return;
      }
      if (res.status === 401) {
        setAuthenticated(false);
        setAuthError('Invalid admin token. Please sign in with your RELAY_ADMIN_KEY or RELAY_API_KEY.');
        return;
      }
      const data = await res.json();
      setDevices(data.devices || []);
      setAuthenticated(true);
      setAuthError('');
      if (data.demoMode || isDemoRoute) {
        setDemoMode(true);
      } else {
        localStorage.setItem('airelay_admin_key', tokenToUse);
      }
    } catch (err) {
      console.error('Failed to fetch devices:', err);
    }
  }, [isDemoRoute]);

  useEffect(() => {
    if (!adminKey) return;
    let inFlight = false;
    let interval: ReturnType<typeof setInterval> | null = null;

    const poll = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        await fetchDevices(adminKey);
      } finally {
        inFlight = false;
      }
    };

    void poll();
    if (demoMode) return;
    interval = setInterval(poll, 10000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (interval) clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [adminKey, demoMode, fetchDevices]);

  const handleAuthSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = keyInput.trim();
    if (!trimmed) {
      setAuthError('Admin token is required.');
      return;
    }
    if (trimmed === adminKey) {
      void fetchDevices(trimmed);
    } else {
      setAdminKey(trimmed);
    }
  };

  return (
    <main style={{ maxWidth: '880px', margin: '0 auto', padding: '2rem 1.25rem', color: '#e5e7eb' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
            <h1 style={{ margin: 0, fontSize: '1.75rem', fontWeight: 700, color: '#fff' }}>💻 Local Relay</h1>
            {demoMode && (
              <span style={{
                padding: '0.2rem 0.6rem',
                borderRadius: '999px',
                fontSize: '0.75rem',
                fontWeight: 600,
                backgroundColor: 'rgba(251, 191, 36, 0.16)',
                border: '1px solid rgba(251, 191, 36, 0.4)',
                color: '#fcd34d',
              }}>
                🧪 Read-Only Demo
              </span>
            )}
          </div>
          <p style={{ margin: '0.3rem 0 0', color: '#9ca3af', fontSize: '0.9rem' }}>
            Run AI Relay locally for Codex, Claude Code, and local scripts with automatic config sync.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center' }}>
          <a
            href="https://github.com/MoyuFamily/ai-relay"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              padding: '0.5rem 0.9rem',
              borderRadius: '8px',
              border: '1px solid rgba(251, 191, 36, 0.28)',
              background: 'rgba(251, 191, 36, 0.08)',
              color: '#fde68a',
              textDecoration: 'none',
              fontSize: '0.85rem',
              fontWeight: 500,
            }}
          >
            ⭐ Star
          </a>
          <Link
            href={isDemoRoute ? '/demo' : '/admin'}
            style={{
              padding: '0.5rem 1rem',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              background: 'rgba(255, 255, 255, 0.05)',
              color: '#d1d5db',
              textDecoration: 'none',
              fontSize: '0.85rem',
            }}
          >
            {isDemoRoute ? '← Back to Demo' : '← Back to Admin'}
          </Link>
        </div>
      </div>

      {!authenticated && (
        <section style={panelStyle} aria-labelledby="local-relay-auth-heading">
          <h2 id="local-relay-auth-heading" style={{ margin: '0 0 1rem', fontSize: '1.15rem', color: '#fff' }}>
            Sign in to view connected devices
          </h2>
          <form onSubmit={handleAuthSubmit} method="post" action="/admin/local-relay" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              <label htmlFor="local-relay-admin-password" style={{ fontSize: '0.9rem', fontWeight: 500, color: '#d1d5db' }}>
                Admin API Key <span aria-hidden="true">*</span>
              </label>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <input
                  id="local-relay-admin-password"
                  name="password"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="current-password"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  required
                  aria-invalid={authError ? 'true' : undefined}
                  aria-describedby={authError ? 'local-relay-auth-error' : 'local-relay-auth-hint'}
                  value={keyInput}
                  onChange={(ev) => {
                    setKeyInput(ev.target.value);
                    if (authError) setAuthError('');
                  }}
                  style={{
                    flex: 1,
                    padding: '0.65rem 0.9rem',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    background: 'rgba(0, 0, 0, 0.3)',
                    color: '#f9fafb',
                    fontSize: '0.95rem',
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  aria-pressed={showKey}
                  onClick={() => setShowKey((prev) => !prev)}
                  style={{
                    padding: '0.65rem 1rem',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    background: 'rgba(255, 255, 255, 0.06)',
                    color: '#e5e7eb',
                    cursor: 'pointer',
                    fontSize: '0.85rem',
                  }}
                >
                  {showKey ? 'Hide key' : 'Show key'}
                </button>
              </div>
              <span id="local-relay-auth-hint" style={{ fontSize: '0.8rem', color: '#9ca3af' }}>
                Enter your configured RELAY_ADMIN_KEY or RELAY_API_KEY.
              </span>
            </div>

            <div role="status" aria-live="polite">
              {authError && (
                <p
                  id="local-relay-auth-error"
                  style={{
                    margin: 0,
                    padding: '0.65rem 0.9rem',
                    borderRadius: '8px',
                    background: 'rgba(239, 68, 68, 0.15)',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    color: '#fca5a5',
                    fontSize: '0.85rem',
                  }}
                >
                  Error: {authError}
                </p>
              )}
            </div>

            <button
              type="submit"
              style={{
                alignSelf: 'flex-start',
                padding: '0.65rem 1.4rem',
                borderRadius: '8px',
                border: 'none',
                background: '#2563eb',
                color: '#fff',
                fontWeight: 600,
                fontSize: '0.95rem',
                cursor: 'pointer',
              }}
            >
              Sign in
            </button>
          </form>
        </section>
      )}

      {authenticated && (
        <section
          style={{
            ...panelStyle,
            border: '1px solid rgba(59, 130, 246, 0.35)',
            background: 'linear-gradient(135deg, rgba(37, 99, 235, 0.14), rgba(15, 23, 42, 0.65))',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: '1.15rem', color: '#fff' }}>
                ⚡ One-Line Connect (Codex / Claude Code / Antigravity)
              </h2>
              <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Generate a 10-minute one-time command to bind your laptop, sync all relays & keys, and start the local daemon automatically.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleGenerateConnectCode()}
              disabled={generatingCode}
              style={{
                padding: '0.55rem 1rem',
                borderRadius: '8px',
                border: 'none',
                background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
                color: '#fff',
                fontWeight: 700,
                fontSize: '0.86rem',
                cursor: generatingCode ? 'not-allowed' : 'pointer',
                opacity: generatingCode ? 0.6 : 1,
                whiteSpace: 'nowrap',
              }}
            >
              {generatingCode ? 'Generating...' : connectCmd ? '🔄 Regenerate Code' : '⚡ Generate Connect Command'}
            </button>
          </div>

          {codeError && (
            <div style={{ color: '#fca5a5', fontSize: '0.84rem', marginBottom: '0.5rem' }}>
              Error: {codeError}
            </div>
          )}

          {connectCmd && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.6rem',
                padding: '0.75rem 0.9rem',
                borderRadius: '10px',
                background: 'rgba(0, 0, 0, 0.45)',
                border: '1px solid rgba(96, 165, 250, 0.35)',
                flexWrap: 'wrap',
              }}
            >
              <code
                style={{
                  flex: 1,
                  minWidth: '220px',
                  color: '#93c5fd',
                  fontSize: '0.86rem',
                  wordBreak: 'break-all',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                }}
              >
                {connectCmd}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyConnectCmd()}
                style={{
                  padding: '0.4rem 0.8rem',
                  borderRadius: '7px',
                  border: '1px solid rgba(96, 165, 250, 0.4)',
                  background: copiedCmd ? 'rgba(16, 185, 129, 0.2)' : 'rgba(59, 130, 246, 0.16)',
                  color: copiedCmd ? '#6ee7b7' : '#bfdbfe',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {copiedCmd ? '✅ Copied' : '📋 Copy'}
              </button>
              <div style={{ width: '100%', fontSize: '0.75rem', color: '#94a3b8' }}>
                Single-use code valid for {Math.floor(connectExpiresIn / 60)} minutes. After running, launch agents with{' '}
                <code style={codePillStyle}>airelay run cc</code>,{' '}
                <code style={codePillStyle}>airelay run codex</code>, or{' '}
                <code style={codePillStyle}>airelay run agy</code>.
              </div>
            </div>
          )}
        </section>
      )}

      <section style={panelStyle}>
        <h2 style={{ margin: '0 0 0.85rem', fontSize: '1.15rem', color: '#fff' }}>Quick Start</h2>
        <ol style={{ margin: 0, paddingLeft: '1.35rem', display: 'flex', flexDirection: 'column', gap: '0.7rem', lineHeight: 1.6 }}>
          <li>
            Install CLI globally:{' '}
            <code style={codePillStyle}>npm install -g @moyutech/airelay</code>
          </li>
          <li>
            Bind this machine to Admin:{' '}
            <code style={codePillStyle}>airelay login {origin}</code>
          </li>
          <li>
            Start background daemon:{' '}
            <code style={codePillStyle}>airelay start -d</code>{' '}
            (or auto-start on boot:{' '}
            <code style={codePillStyle}>airelay service install</code>)
          </li>
          <li>
            Zero-pollution launch:{' '}
            <code style={codePillStyle}>airelay run cc</code> ·{' '}
            <code style={codePillStyle}>airelay run codex</code> ·{' '}
            <code style={codePillStyle}>airelay run agy</code>
          </li>
          <li>
            Or configure permanently:{' '}
            <code style={codePillStyle}>airelay agent:install cc</code> ·{' '}
            <code style={codePillStyle}>airelay agent:install codex</code> ·{' '}
            <code style={codePillStyle}>airelay agent:install agy</code>
          </li>
        </ol>
      </section>

      {authenticated && (
        <section style={panelStyle}>
          <h2 style={{ margin: '0 0 0.85rem', fontSize: '1.15rem', color: '#fff' }}>Connected Devices</h2>
          {devices.length === 0 ? (
            <p style={{ margin: 0, color: '#9ca3af', fontSize: '0.9rem' }}>No devices connected yet.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.1)', color: '#9ca3af' }}>
                    <th style={{ textAlign: 'left', padding: '0.6rem 0.5rem' }}>Name</th>
                    <th style={{ textAlign: 'left', padding: '0.6rem 0.5rem' }}>Platform</th>
                    <th style={{ textAlign: 'left', padding: '0.6rem 0.5rem' }}>Status</th>
                    <th style={{ textAlign: 'left', padding: '0.6rem 0.5rem' }}>Last Seen</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.map((device) => (
                    <tr key={device.id} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.06)' }}>
                      <td style={{ padding: '0.65rem 0.5rem', color: '#f3f4f6', fontWeight: 500 }}>{device.name}</td>
                      <td style={{ padding: '0.65rem 0.5rem', color: '#d1d5db' }}>{device.platform}</td>
                      <td style={{ padding: '0.65rem 0.5rem' }}>
                        <span
                          style={{
                            padding: '0.2rem 0.55rem',
                            borderRadius: '999px',
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            background: device.status === 'online' ? 'rgba(16, 185, 129, 0.18)' : 'rgba(156, 163, 175, 0.18)',
                            color: device.status === 'online' ? '#34d399' : '#9ca3af',
                          }}
                        >
                          {device.status}
                        </span>
                      </td>
                      <td style={{ padding: '0.65rem 0.5rem', color: '#9ca3af', fontSize: '0.82rem' }}>
                        {device.last_heartbeat ? new Date(device.last_heartbeat).toLocaleString() : 'Never'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
