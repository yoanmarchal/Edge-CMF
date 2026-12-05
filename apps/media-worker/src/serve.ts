/**
 * Diffusion d'un objet R2 en HTTP — ETag/304, Range/416, cache edge versionné.
 *
 * Ce module est PARTAGÉ entre le media-worker et le front public. Le front
 * exposait `/media/*` en reproxiant vers le media-worker par Service Binding ;
 * il lit désormais le bucket R2 directement et appelle cette fonction.
 *
 * Ce que ça économise : un saut interne par fichier servi — la latence et le
 * CPU d'un second isolat (routage Hono, recopie des en-têtes), plus une
 * sous-requête sur le plafond de 32 invocations par requête. Ce que ça
 * n'économise PAS en forfait Standard : des requêtes facturées. Selon la grille
 * Cloudflare, un appel par Service Binding n'est pas compté comme une requête
 * supplémentaire, seul le CPU des deux Workers l'est. La documentation ne dit
 * rien du forfait gratuit sur ce point.
 *
 * La logique de diffusion n'est pas dupliquée : c'est la partie délicate
 * (bornes de Range, revalidation conditionnelle, clé de cache versionnée par
 * ETag), elle n'existe qu'ici.
 *
 * Volontairement agnostique du runtime : aucune dépendance à Hono ni au
 * contexte d'exécution. `waitUntil` est injecté par l'appelant, qui seul sait
 * comment y accéder (`c.executionCtx.waitUntil` côté worker,
 * `import { waitUntil }` côté Astro).
 */

/** Retire les guillemets et le préfixe « faible » d'un ETag pour comparaison. */
export function stripEtag(value: string): string {
  return value.replace(/^W\//, '').replace(/^"|"$/g, '');
}

/**
 * Résultat d'analyse d'un en-tête `Range`.
 * `unsatisfiable` déclenche un 416, distinct d'un en-tête simplement absent ou
 * non géré — que la spécification demande de traiter comme une requête pleine.
 */
export type RangeResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsatisfiable' }
  | { readonly kind: 'range'; readonly range: { offset: number; length?: number } };

/**
 * Analyse `Range`, formes `bytes=début-fin`, `bytes=début-` et `bytes=-N`.
 *
 * Les bornes sont validées ICI plutôt que laissées à R2 : un `bytes=-500` (les
 * N derniers octets, émis par plusieurs lecteurs vidéo) et un décalage au-delà
 * de la taille du fichier faisaient lever R2, soit une 500 sur une requête
 * pourtant légitime.
 *
 * Le multi-range (`bytes=0-99,200-299`) n'est volontairement pas géré : la
 * spécification autorise à l'ignorer et à répondre 200 avec le corps complet,
 * ce que fait `kind: 'none'`.
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
  if (header === undefined) return { kind: 'none' };

  // Suffixe : les N derniers octets.
  const suffix = /^bytes=-(\d+)$/.exec(header);
  if (suffix?.[1] !== undefined) {
    const n = Number(suffix[1]);
    if (n === 0) return { kind: 'unsatisfiable' };
    const length = Math.min(n, size);
    return { kind: 'range', range: { offset: size - length, length } };
  }

  const m = /^bytes=(\d+)-(\d*)$/.exec(header);
  if (m?.[1] === undefined) return { kind: 'none' };

  const offset = Number(m[1]);
  if (offset >= size) return { kind: 'unsatisfiable' };

  const rawEnd = m[2] !== undefined && m[2] !== '' ? Number(m[2]) : undefined;
  if (rawEnd === undefined) {
    // Sans borne de fin : lecture jusqu'à la fin de l'objet (R2Range).
    return { kind: 'range', range: { offset } };
  }
  if (rawEnd < offset) return { kind: 'unsatisfiable' };
  // Une borne de fin au-delà du fichier est tronquée, pas rejetée (RFC 9110).
  const end = Math.min(rawEnd, size - 1);
  return { kind: 'range', range: { offset, length: end - offset + 1 } };
}

/**
 * En-têtes de diffusion. Les fichiers sont REMPLAÇABLES sur place (édition),
 * donc pas d'`immutable` aveugle : revalidation ETag côté navigateur
 * (max-age court + stale-while-revalidate), le gros du travail étant fait par
 * le cache edge versionné par ETag.
 */
export function serveHeaders(obj: R2Object): Headers {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('cache-control', 'public, max-age=300, stale-while-revalidate=86400');
  // Un SVG peut embarquer du script : neutralisé même servi inline.
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
  return headers;
}

/** Sous-ensemble de R2Bucket réellement utilisé pour la diffusion. */
export interface ReadableBucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, options?: { range?: { offset: number; length?: number } }): Promise<R2ObjectBody | null>;
}

export interface ServeOptions {
  /** Prolonge l'exécution pour l'écriture du cache, sans retarder la réponse. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Réponse 404. Laissée à l'appelant : JSON côté API, texte côté site public. */
  readonly notFound: () => Response;
}

/**
 * Sert un objet R2, ou une 404 / 304 / 416 selon la requête.
 *
 * Le cache edge est versionné par l'ETag R2 : un remplacement de fichier
 * change l'ETag, donc la clé de cache, donc l'ancienne entrée devient
 * inatteignable instantanément — même principe que les tags versionnés du
 * content-worker.
 */
export async function serveMediaObject(
  bucket: ReadableBucket,
  key: string,
  request: Request,
  options: ServeOptions,
): Promise<Response> {
  const meta = await bucket.head(key);
  if (meta === null) return options.notFound();

  const headers = serveHeaders(meta);

  // URL versionnée (`?v=` estampillé au rendu SSR, façon itok Drupal) :
  // chaque version a une URL unique → cache immuable sans risque.
  const url = new URL(request.url);
  if (url.searchParams.has('v')) {
    headers.set('cache-control', 'public, max-age=31536000, immutable');
  }

  // Revalidation navigateur : 304 sans corps ni lecture R2.
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch !== null && stripEtag(ifNoneMatch) === stripEtag(meta.httpEtag)) {
    return new Response(null, { status: 304, headers });
  }

  // Requêtes Range : streaming direct depuis R2, hors cache.
  const parsed = parseRange(request.headers.get('range') ?? undefined, meta.size);
  if (parsed.kind === 'unsatisfiable') {
    // `Content-Range: bytes */<taille>` est ce qui permet au client de se
    // recaler. Sans ça, R2 levait et le client recevait une 500.
    headers.set('content-range', `bytes */${meta.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (parsed.kind === 'range') {
    const { range } = parsed;
    const partial = await bucket.get(key, { range });
    if (partial === null || partial.body === null) return options.notFound();
    const end = range.length !== undefined ? range.offset + range.length - 1 : meta.size - 1;
    headers.set('content-range', `bytes ${range.offset}-${end}/${meta.size}`);
    headers.set('content-length', String(end - range.offset + 1));
    return new Response(partial.body, { status: 206, headers });
  }

  // Cache edge (API Cache Workers), versionné par ETag.
  const cache = caches.default;
  const cacheKey = new Request(
    `https://media-cache.interne/${encodeURI(key)}?etag=${stripEtag(meta.httpEtag)}`,
  );
  const cached = await cache.match(cacheKey);
  if (cached !== undefined) {
    // En-têtes recalculés pour CETTE requête, pas ceux stockés : la clé de cache
    // ignore `?v=`, donc l'entrée a pu être écrite par une requête versionnée
    // (`immutable`) ou non. Reprendre ses en-têtes servait `immutable` à une
    // URL non versionnée — un fichier remplacé restait alors périmé un an dans
    // les navigateurs.
    const hit = new Response(cached.body, { status: 200, headers });
    hit.headers.set('accept-ranges', 'bytes');
    hit.headers.set('x-media-cache', 'hit');
    return hit;
  }

  const obj = await bucket.get(key);
  if (obj === null || obj.body === null) return options.notFound();

  const res = new Response(obj.body, { status: 200, headers });
  const store = cache.put(cacheKey, res.clone()).catch((error: unknown) => {
    console.error({ event: 'media.cache_put_failed', key, error: String(error) });
  });
  if (options.waitUntil !== undefined) options.waitUntil(store);
  else void store;

  res.headers.set('accept-ranges', 'bytes');
  return res;
}
