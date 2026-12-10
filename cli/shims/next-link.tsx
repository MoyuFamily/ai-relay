import React from 'react';

type Href = string | { pathname?: string; query?: Record<string, string | number | boolean | undefined> };

export interface LinkProps extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  href: Href;
  prefetch?: boolean;
  replace?: boolean;
  scroll?: boolean;
}

function resolveHref(href: Href): string {
  if (typeof href === 'string') return href;
  const base = href.pathname || '/';
  if (!href.query) return base;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(href.query)) {
    if (v !== undefined) params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? base + '?' + qs : base;
}

export default function Link({ href, prefetch: _p, replace: _r, scroll: _s, children, ...rest }: LinkProps) {
  return (
    <a href={resolveHref(href)} {...rest}>
      {children}
    </a>
  );
}
