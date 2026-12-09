import type { Metadata } from 'next';
import AdminConsole from '../admin/AdminConsole';

export const metadata: Metadata = {
  title: 'Live Demo (No Login)',
  description:
    'Interactive read-only Admin Console demo for AI Relay. Explore multi-relay key pools, Tier routing, balance probing, health checks, and usage analytics with zero login.',
  alternates: {
    canonical: '/demo',
  },
  openGraph: {
    title: 'AI Relay — Interactive Live Demo (No Login)',
    description:
      'Explore the AI Relay visual Admin Console in read-only sandbox mode: multi-relay key pools, Tier routing, balance probing, and request logs.',
    url: '/demo',
    images: ['/og-image.png'],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'AI Relay — Interactive Live Demo (No Login)',
    description: 'Try the AI Relay Admin Console in sandbox mode without login.',
    images: ['/og-image.png'],
  },
};

export default function DemoPage() {
  return <AdminConsole isDemoRoute />;
}
