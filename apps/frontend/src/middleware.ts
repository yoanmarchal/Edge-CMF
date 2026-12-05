import { defineMiddleware } from 'astro:middleware';
import { env, waitUntil } from 'cloudflare:workers';
import { fetchActiveTheme } from './lib/api';

/**
 * Page cache à la Drupal pour le site public (100 % anonyme, pas de session) :
 *
 * 1. L'ETag d'une page combine son CHEMIN et la signature des tags de cache
 *    dont elle dépend RÉELLEMENT (mêmes clés KV que les workers).
 *    Navigateur : `If-None-Match` → 304 sans aucun rendu SSR.
 * 2. Le HTML rendu est mis en cache edge (API Cache), clé versionnée par la
 *    même signature : tant que rien ne change, la page sort du cache ; une
 *    mutation fait avancer son tag et invalide ETag + cache edge.
 *
 * `/media/*` est exclu : les binaires ont leur propre stratégie (ETag R2,
 * URLs versionnées immuables, cache edge du media-worker).
 */

type Tag = 'content' | 'types' | 'taxonomy' | 'settings' | 'media';


/**
 * Tags dont dépend réellement une route.
 *
 * Auparavant les CINQ tags entraient dans la signature de TOUTES les pages :
 * modifier le texte alternatif d'un média purgeait l'intégralité du site,
 * y compris les pages sans le moindre média. Toute la granularité du
 * content-worker — qui range soigneusement ses lectures par famille — était
 * annulée au dernier étage.
 *
 * `settings` porte le thème actif, injecté dans le <head> de chaque page :
 * il est donc partout. `types` en revanche n'influence aucun rendu public,
 * les valeurs de champs étant rendues de façon agnostique du bundle.
 */
function tagsForPath(pathname: string): readonly Tag[] {
  // Accueil : liste de titres, aucun champ ni terme rendu.
  if (pathname === '/') return ['content', 'settings'];
  // Page de contenu : champs, termes hydratés et médias référencés.
  return ['content', 'taxonomy', 'settings', 'media'];
}

/**
 * En-têtes de sécurité du HTML public.
 *
 * La CSP est volontairement stricte et REND COMPTE de ce que le site fait
 * réellement : styles et images seulement, aucun script. Le front public
 * n'embarque aucun JavaScript (les îlots Preact vivent dans l'admin, projet
 * séparé) — `script-src 'none'` est donc exact aujourd'hui. Le jour où une
 * page aura besoin d'un script, la CSP le refusera bruyamment : c'est le
 * comportement voulu, pas un obstacle à contourner d'un `unsafe-inline`.
 *
 * `style-src 'unsafe-inline'` reste nécessaire : Astro injecte les styles de
 * composants en ligne.
 *
 * Pas de HSTS ici : il se règle au niveau de la zone Cloudflare, et le poser
 * depuis le Worker risquerait de le manquer sur les réponses non couvertes.
 */
function applySecurityHeaders(headers: Headers): void {
  headers.set(
    'content-security-policy',
    [
      "default-src 'none'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self'",
      "script-src 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; '),
  );
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
}

/**
 * Micro-cache des versions de tags en mémoire d'isolat.
 *
 * La fenêtre est passée de 1 s à 30 s. Ça paraît beaucoup, ça ne l'est pas :
 * KV est lui-même éventuellement cohérent sur ~60 s entre POP, et son
 * `cacheTtl` minimum est de 30 s. Lire plus souvent que ça ne donne PAS de
 * données plus fraîches — ça ne fait que consommer le quota.
 *
 * L'enjeu est réel sur le plan gratuit : 100 000 lectures KV par jour. Chaque
 * isolat froid, dans chaque POP, repayait 5 lectures toutes les secondes. Ce
 * plafond pouvait être atteint AVANT celui des requêtes Workers.
 */
const VERSION_TTL_MS = 30_000;

/** `cacheTtl` des lectures KV de versions : le minimum de la plateforme. */
const KV_CACHE_TTL_S = 30;

/** Mémoïsation PAR TAG : une entrée fraîche n'est pas relue parce qu'une autre a expiré. */
const versionCache = new Map<Tag, { value: string; at: number }>();

/**
 * Lit les versions des tags demandés — et EUX SEULS.
 *
 * Le code lisait les cinq tags à chaque fois, puis n'en gardait que ceux dont
 * la route dépend. Sur le plan gratuit c'est le quota qui trinque : les
 * lectures KV plafonnent à 100 000 par jour, et lire 5 clés par requête revient
 * à consommer ce quota cinq fois plus vite que le quota de requêtes lui-même.
 * L'accueil n'a besoin que de 2 tags, une page de contenu de 4.
 *
 * Alternative écartée : fusionner les cinq clés en une seule valeur JSON
 * (1 lecture au lieu de 5). Le gain est plus net, mais l'écriture devient un
 * lire-modifier-écrire : deux mutations concurrentes sur des tags différents
 * pourraient s'écraser mutuellement. Perdre des invalidations est précisément
 * le problème non résolu de ce projet (P1-2) — je n'ajoute pas une seconde
 * façon de le déclencher pour économiser des lectures.
 */
async function tagVersions(tags: readonly Tag[]): Promise<Map<Tag, string>> {
  const now = Date.now();
  const stale = tags.filter((t) => {
    const hit = versionCache.get(t);
    return hit === undefined || now - hit.at >= VERSION_TTL_MS;
  });

  if (stale.length > 0) {
    // `cacheTtl` demande à KV de garder la valeur dans le POP : lecture
    // d'origine évitée pour les isolats qui se réveillent au même endroit.
    //
    // 30 s, le minimum accepté — et pas davantage. Cette valeur s'AJOUTE au
    // micro-cache d'isolat ci-dessus : à 300 s, une publication pouvait mettre
    // plus de cinq minutes à apparaître (ETag et clé de cache calculés sur
    // l'ancienne version), alors que tout le reste du projet raisonne sur
    // une fraîcheur de l'ordre de la minute.
    const read = await Promise.all(
      stale.map((t) => env.CACHE_KV.get(`cache-tag:${t}`, { cacheTtl: KV_CACHE_TTL_S })),
    );
    stale.forEach((t, i) => versionCache.set(t, { value: read[i] ?? '0', at: now }));
  }

  return new Map(tags.map((t): [Tag, string] => [t, versionCache.get(t)?.value ?? '0']));
}

/**
 * `Cache-Control` envoyé au NAVIGATEUR : il revalide à chaque visite (304 via
 * l'ETag), sans quoi une mutation ne lui parviendrait qu'à expiration.
 */
const BROWSER_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/**
 * Durée de vie de la copie dans le cache EDGE.
 *
 * La copie stockée portait le `Cache-Control` du navigateur (`max-age=0`) :
 * la Cache API la considérait donc expirée dès l'écriture, et AUCUNE page ne
 * sortait jamais du cache — chaque visite payait un rendu SSR complet.
 *
 * La clé de cache est versionnée par la signature des tags : une mutation
 * invalide l'entrée sans attendre ce délai. Il ne borne que le cas d'une
 * invalidation perdue (une écriture KV par seconde et par clé, P1-2), d'où la
 * même valeur que le `s-maxage` du content-worker — à rallonger avec lui.
 */
const EDGE_CACHE_CONTROL = 'public, s-maxage=60';

/**
 * Statuts mis en cache edge. Le 404 y est : robots et liens morts redemandent
 * sans cesse les mêmes adresses, et chaque 404 coûtait un rendu complet plus
 * un appel au content-worker. Sans risque de servir un 404 périmé : la
 * publication d'un contenu fait avancer le tag `content`, donc change la clé.
 *
 * Limite assumée : une adresse aléatoire demandée UNE fois n'en profite pas.
 */
const CACHEABLE_STATUSES: ReadonlySet<number> = new Set([200, 404]);

async function signatureFor(
  pathname: string,
): Promise<{ signature: string; versions: Map<Tag, string> }> {
  const tags = tagsForPath(pathname);
  const versions = await tagVersions(tags);
  return { signature: tags.map((t) => `${t}:${versions.get(t) ?? '0'}`).join('|'), versions };
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request } = context;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.pathname.startsWith('/media/')) {
    return next();
  }

  const { signature, versions } = await signatureFor(url.pathname);
  // La version du tag `media` qui entre dans la signature de CETTE page est
  // transmise au rendu : les URLs `?v=` sont mémoïsées par version (voir
  // `media-versions.ts`). Une page rendue sous une nouvelle signature ne peut
  // donc plus réutiliser un `?v=` résolu sous l'ancienne.
  const mediaVersion = versions.get('media');
  if (mediaVersion !== undefined) context.locals.mediaVersion = mediaVersion;
  // Le chemin entre dans l'ETag. Sans lui, toutes les pages du site
  // partageaient le MÊME ETag : le navigateur indexant par URL, ça
  // fonctionnait — mais tout intermédiaire qui déduplique par ETag se
  // trompait, et rien ne signalait l'ambiguïté.
  const etag = `W/"${url.pathname}:${signature}"`;

  // Rien n'a changé depuis la dernière visite : 304, zéro rendu.
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, vary: 'Accept-Encoding', 'x-page-cache': 'revalidated' },
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(
    `https://front-cache.internal/${encodeURIComponent(signature)}${url.pathname}${url.search}`,
  );
  const cached = await cache.match(cacheKey);
  if (cached !== undefined) {
    const out = new Response(cached.body, cached);
    // La copie stockée porte le `s-maxage` du cache edge : il ne doit pas
    // atteindre le navigateur.
    out.headers.set('cache-control', BROWSER_CACHE_CONTROL);
    out.headers.set('x-page-cache', 'hit');
    return out;
  }

  // Thème résolu ICI, avant le rendu, et non dans `Base.astro` : le rendu est
  // streamé, donc une fois `next()` revenu les en-têtes sont décidés. Il faut
  // savoir AVANT si la page sera dégradée.
  const { theme, degraded } = await fetchActiveTheme();
  context.locals.activeTheme = theme;

  const res = await next();

  // Page rendue en mode dégradé (content-worker indisponible pour les
  // réglages) : servie au visiteur, mais ni mise en cache ni dotée d'un ETag.
  // Sinon la panne passagère restait figée — 304 sur la page au thème de
  // repli jusqu'à la prochaine modification des réglages.
  if (degraded) {
    const headers = new Headers(res.headers);
    headers.set('cache-control', 'no-store');
    headers.delete('etag');
    applySecurityHeaders(headers);
    headers.set('x-page-cache', 'bypass-degraded');
    return new Response(res.body, { status: res.status, headers });
  }

  // Les pages 200 ne sont mises en cache que si elles sont du HTML (pas les
  // endpoints). Les 404, eux, sont souvent du texte brut (`[slug].astro`).
  const isHtml = (res.headers.get('content-type') ?? '').includes('text/html');
  if (!CACHEABLE_STATUSES.has(res.status) || (res.status === 200 && !isHtml)) {
    return res;
  }
  const status = res.status;

  const headers = new Headers(res.headers);
  // Pas d'ETag sur un 404 : un 304 n'a de sens que pour une ressource qui existe.
  if (status === 200) headers.set('etag', etag);
  headers.set('cache-control', BROWSER_CACHE_CONTROL);
  headers.set('vary', 'Accept-Encoding');
  applySecurityHeaders(headers);

  // La copie destinée au cache est un CLONE du flux : le HTML n'est plus
  // bufferisé par un `await res.text()`, qui supprimait le streaming SSR
  // d'Astro et repoussait d'autant le premier octet.
  const out = new Response(res.body, { status, headers });
  const toStore = out.clone();

  // La Cache API refuse par exception une réponse porteuse de `Set-Cookie`.
  // Le site est anonyme aujourd'hui ; le jour où une route poserait un
  // cookie, l'exception ferait tomber toutes les pages. On retire l'en-tête
  // de la copie stockée plutôt que d'attendre l'incident.
  const storable = new Headers(headers);
  storable.delete('set-cookie');
  storable.set('cache-control', EDGE_CACHE_CONTROL);

  // `waitUntil` au lieu d'un `await` : l'écriture dans le cache edge ne
  // s'ajoute plus au temps de réponse.
  waitUntil(
    cache
      .put(cacheKey, new Response(toStore.body, { status, headers: storable }))
      .catch((error: unknown) => {
        console.error({ event: 'page_cache.put_failed', path: url.pathname, error: String(error) });
      }),
  );

  out.headers.set('x-page-cache', 'miss');
  return out;
});
