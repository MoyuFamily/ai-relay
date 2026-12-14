// ============================================================
// AI Relay CLI — Embedded Browser SPA Entry Point
// ============================================================
// Renders the exact AdminConsole / LocalRelayConsole React components
// without requiring Next.js at runtime.

import React from 'react';
import { createRoot } from 'react-dom/client';
import '../../src/app/globals.css';
import { ToastProvider } from '../../src/app/components/Toast';
import { ErrorBoundary } from '../../src/app/components/ErrorBoundary';
import AdminConsole from '../../src/app/admin/AdminConsole';
import LocalRelayConsole from '../../src/app/admin/local-relay/LocalRelayConsole';
import LocalRelayVerifyPage from '../../src/app/admin/local-relay/verify/page';

function LocalWebApp() {
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/admin';

  let content: React.ReactNode;
  if (pathname.startsWith('/admin/local-relay/verify')) {
    content = <LocalRelayVerifyPage />;
  } else if (pathname.startsWith('/admin/local-relay')) {
    content = <LocalRelayConsole />;
  } else {
    content = <AdminConsole embedded />;
  }

  return (
    <ErrorBoundary>
      <ToastProvider>{content}</ToastProvider>
    </ErrorBoundary>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<LocalWebApp />);
}
