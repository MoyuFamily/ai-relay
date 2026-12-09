import type { MetadataRoute } from 'next';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://airelay.moyuday.com';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/demo'],
        disallow: ['/admin', '/api/', '/v1/', '/v1beta/'],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
