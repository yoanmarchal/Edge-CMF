import type { APIRoute } from 'astro';
import { env, waitUntil } from 'cloudflare:workers';
import { serveMediaObject } from '@edge-cmf/media-worker/serve';

/**
 * Diffusion publique des médias — /media/2026/07/photo-a1b2c3d4.jpg
 *
 * Lecture DIRECTE du bucket R2. Cette route reproxiait vers le media-worker par
 * Service Binding, ce qui coûtait une seconde invocation de Worker par fichier
 * servi — le poste le plus lourd du budget de requêtes sur le plan gratuit.
 *
 * La logique (ETag/304, Range/416, cache edge versionné par ETag) est celle du
 * media-worker, importée et non recopiée : c'est la partie délicate, elle ne
 * doit exister qu'à un seul endroit.
 */
export const GET: APIRoute = async ({ params, request }) =>
  serveMediaObject(env.MEDIA, params.key ?? '', request, {
    waitUntil,
    notFound: () => new Response('Introuvable', { status: 404 }),
  });
