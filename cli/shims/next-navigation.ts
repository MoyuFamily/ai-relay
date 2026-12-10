import { useMemo } from 'react';

export function useSearchParams(): URLSearchParams {
  return useMemo(() => {
    if (typeof window === 'undefined') {
      return new URLSearchParams();
    }
    return new URLSearchParams(window.location.search);
  }, []);
}

export function usePathname(): string {
  if (typeof window === 'undefined') return '/admin';
  return window.location.pathname;
}

export function useRouter() {
  return {
    push(href: string) {
      window.location.assign(href);
    },
    replace(href: string) {
      window.location.replace(href);
    },
    back() {
      window.history.back();
    },
    refresh() {
      window.location.reload();
    },
  };
}
