// Serves admin-uploaded product images from Netlify Blobs at /uploads/<filename>.
import { getStore } from '@netlify/blobs';

export default async (req) => {
  const name = decodeURIComponent(new URL(req.url).pathname.replace(/^\/uploads\//, ''));
  if (!name || name.includes('/')) return new Response('Not Found', { status: 404 });

  const store = getStore({ name: 'uploads', consistency: 'strong' });
  const result = await store.getWithMetadata(name, { type: 'arrayBuffer' });
  if (!result) return new Response('Not Found', { status: 404 });

  return new Response(result.data, {
    headers: {
      'Content-Type': result.metadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
};

export const config = {
  path: '/uploads/*',
};
