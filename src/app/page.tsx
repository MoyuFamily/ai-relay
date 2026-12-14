import { PROVIDERS } from '@/lib/providers';
import pkg from '../../package.json';
import Homepage, { type HomepageProvider } from './Homepage';

export const dynamic = 'force-static';

const HOMEPAGE_HIDDEN_VARIANTS = new Set(['xiaomi_sgp_coding', 'xiaomi_coding']);

const JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'AI Relay',
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Cross-platform (Cloudflare Workers, Vercel, Docker, macOS, Linux, Windows)',
  softwareVersion: pkg.version,
  license: 'https://opensource.org/licenses/MIT',
  url: 'https://airelay.moyuday.com',
  downloadUrl: 'https://www.npmjs.com/package/@moyutech/airelay',
  codeRepository: 'https://github.com/MoyuFamily/ai-relay',
  description:
    'Lightweight personal multi-relay AI API gateway supporting OpenAI, Claude (/v1/messages), and Gemini Native (/v1beta) protocols with Tier routing, 429 cooldown, balance probing, and local CLI.',
  offers: {
    '@type': 'Offer',
    price: '0',
    priceCurrency: 'USD',
  },
};

export default function Home() {
  const providers: HomepageProvider[] = Object.entries(PROVIDERS)
    .filter(([id]) => !HOMEPAGE_HIDDEN_VARIANTS.has(id))
    .map(([id, config]) => ({
      id,
      name: config.displayName,
      prefixes: config.modelPrefixes,
      models: config.models || [],
    }));

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }}
      />
      <Homepage providers={providers} />
    </>
  );
}
