import type { Metadata } from 'next';
import './globals.css';
import { ToastProvider } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://airelay.moyuday.com';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'AI Relay — Personal Multi-Relay AI API Gateway for Claude Code, Codex & Gemini',
    template: '%s | AI Relay',
  },
  description:
    'Lightweight personal AI API gateway uniting OpenAI (/v1), Claude (/v1/messages), and Gemini Native (/v1beta). Aggregate official APIs and NewAPI/OneAPI relays with Tier routing, 429 cooldown, balance probing, 1-click Cloudflare/Vercel/Docker deploy, and local airelay CLI.',
  keywords: [
    'AI Relay',
    'AI API Gateway',
    'LLM Gateway',
    'Claude Code proxy',
    'Codex CLI proxy',
    'Gemini Native v1beta',
    'NewAPI aggregator',
    'OneAPI relay',
    'Cloudflare Workers AI gateway',
    'self-hosted LLM router',
    'OpenAI compatible proxy',
    'Anthropic API proxy',
  ],
  authors: [{ name: 'MoyuFamily', url: 'https://github.com/MoyuFamily/ai-relay' }],
  creator: 'MoyuFamily',
  alternates: {
    canonical: '/',
  },
  openGraph: {
    type: 'website',
    url: SITE_URL,
    siteName: 'AI Relay',
    title: 'AI Relay — One Gateway for Claude Code, Codex & Gemini Native',
    description:
      'Aggregate official APIs & NewAPI/OneAPI relays with Tier routing, 429 cooldown, unified balance probing, free Cloudflare/Vercel deploy, and zero-pollution local CLI.',
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: 'AI Relay — Personal Multi-Relay AI API Gateway',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'AI Relay — One Gateway for Claude Code, Codex & Gemini Native',
    description:
      'Personal multi-relay AI API gateway for Claude Code, Codex, and Gemini Native. Free Cloudflare Workers / Vercel / Docker deploy & local CLI.',
    images: ['/og-image.png'],
  },
  robots: {
    index: true,
    follow: true,
  },
  icons: {
    icon: '/favicon.svg',
    apple: '/favicon.svg',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body style={{
        margin: 0,
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        backgroundColor: '#0a0a0f',
        color: '#e0e0e0',
      }}>
        <ErrorBoundary>
          <ToastProvider>
            {children}
          </ToastProvider>
        </ErrorBoundary>
      </body>
    </html>
  );
}
