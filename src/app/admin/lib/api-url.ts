// ============================================================
// AI Relay Admin — Demo-Aware API URL Helper
// ============================================================
// Keeps /admin → /api/admin/* 100% untouched, while routing /demo
// pages strictly to the isolated read-only /api/demo/* namespace.

export function isDemoRoutePath(): boolean {
  return typeof window !== 'undefined' && window.location.pathname.startsWith('/demo');
}

export function adminApiUrl(path: string, forceDemo?: boolean): string {
  const useDemo = forceDemo ?? isDemoRoutePath();
  if (!useDemo) return path;

  if (path === '/api/admin' || path.startsWith('/api/admin/') || path.startsWith('/api/admin?')) {
    return path.replace(/^\/api\/admin/, '/api/demo');
  }
  if (path === '/api/local' || path.startsWith('/api/local/') || path.startsWith('/api/local?')) {
    return path.replace(/^\/api\/local/, '/api/demo/local');
  }
  return path;
}
