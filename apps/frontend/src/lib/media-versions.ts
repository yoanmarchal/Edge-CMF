import { env } from 'cloudflare:workers';

/**
 * Résolution des URLs média versionnées (`?v=<epoch d'upload>`, équivalent du
 * jeton `itok` de Drupal).
 *
 * ## Le problème
 *
 * `FieldValue.astro` interrogeait le media-worker UNE FOIS PAR VALEUR pour
 * récupérer un seul horodatage. Une page de trente images déclenchait trente
 * sous-requêtes, sérialisées par paquets de six — la limite de connexions
 * simultanées est partagée avec les workers appelés par Service Binding.
 *
 * ## Ce qui a été écarté, et pourquoi
 *
 * **Figer la version à l'écriture** (stocker `/media/clé?v=…` dans
 * `fields_json` au moment de l'enregistrement) supprimerait toute sous-requête.
 * Mais un média est REMPLAÇABLE sur place, à clé constante : après un
 * remplacement, les contenus continueraient d'émettre l'ancienne version, et
 * comme les URLs versionnées sont servies en `immutable, max-age=1an`, les
 * navigateurs ne retéléchargeraient jamais le nouveau fichier. Le N+1 payait
 * précisément cette exactitude.
 *
 * **Utiliser la version du tag `media`** comme cache-buster global
 * (`?v=<version du tag>`) coûterait zéro sous-requête et resterait correct —
 * mais toucher un seul texte alternatif invaliderait le cache navigateur de
 * TOUTES les images du site. Piste valable si la bande passante le permet ;
 * c'est un arbitrage produit, pas technique.
 *
 * ## Ce qui est fait ici
 *
 * Mémoïsation à l'échelle de l'isolat, même motif que `sigCache` dans
 * `middleware.ts`. La sémantique est INCHANGÉE (on lit toujours le vrai
 * horodatage), mais une clé donnée n'est résolue qu'une fois par fenêtre :
 * les répétitions au sein d'une page comme entre requêtes deviennent
 * gratuites. Combiné au cache de page, le coût réel tend vers zéro.
 *
 * La fenêtre est volontairement courte : un remplacement de média doit se voir
 * vite. Elle borne le retard, elle ne l'annule pas.
 *
 * ## Génération : la version du tag `media`
 *
 * Les entrées sont indexées par la version du tag `media` QUI ENTRE DANS LA
 * SIGNATURE DE LA PAGE (posée par le middleware dans `Astro.locals`). Sans
 * ça, ce cache et celui des versions de tags expiraient indépendamment :
 * une page pouvait être rendue sous la NOUVELLE signature (donc mise en cache
 * et dotée d'un nouvel ETag) tout en émettant l'ANCIEN `?v=` — et comme les
 * URLs versionnées sont `immutable`, les navigateurs gardaient l'ancienne
 * image jusqu'à la modification de média suivante.
 *
 * Avec la génération dans la clé, c'est impossible par construction : le
 * media-worker fait avancer le tag APRÈS l'écriture R2, donc toute résolution
 * faite sous la nouvelle version lit le nouveau fichier.
 *
 * Sans génération connue (route hors middleware), pas de mémoïsation : on lit
 * R2 à chaque fois plutôt que de risquer un `?v=` périmé.
 */

const TTL_MS = 30_000;

interface Entry {
  readonly url: string;
  readonly at: number;
}

const cache = new Map<string, Entry>();

/** Empêche l'isolat de retenir indéfiniment les clés d'un gros catalogue. */
const MAX_ENTRIES = 500;

function remember(cacheKey: string | null, url: string): string {
  if (cacheKey === null) return url;
  // Vider d'un bloc évacue aussi les entrées des générations passées.
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(cacheKey, { url, at: Date.now() });
  return url;
}

/**
 * `/media/<clé>` → `/media/<clé>?v=<epoch>`.
 * Repli sur le chemin nu si le média a disparu : une image cassée vaut mieux
 * qu'une page cassée, mais l'incohérence part dans les journaux.
 */
export async function versionedMediaUrl(
  path: string,
  generation: string | undefined,
): Promise<string> {
  const cacheKey = generation !== undefined ? `${generation}|${path}` : null;
  const hit = cacheKey !== null ? cache.get(cacheKey) : undefined;
  if (hit !== undefined && Date.now() - hit.at < TTL_MS) return hit.url;

  const key = path.replace(/^\/media\//, '');
  try {
    // `head()` R2 direct au lieu d'un aller-retour vers le media-worker : un
    // saut interne de moins par média distinct, sur un chemin qui n'avait
    // besoin que d'un horodatage.
    const meta = await env.MEDIA.head(key);
    if (meta === null) {
      console.error({ event: 'media.version_lookup_failed', key });
      // L'échec est mémoïsé lui aussi : sans ça, un média manquant référencé
      // vingt fois dans une page relance vingt appels voués à échouer.
      return remember(cacheKey, path);
    }
    return remember(cacheKey, `${path}?v=${meta.uploaded.getTime()}`);
  } catch (error: unknown) {
    console.error({ event: 'media.version_lookup_threw', key, error: String(error) });
    return remember(cacheKey, path);
  }
}

/**
 * Résout un lot de chemins en dédoublonnant d'abord.
 *
 * Une galerie qui affiche vingt fois la même image ne doit produire qu'une
 * seule résolution — `Promise.all` sur la liste brute en aurait lancé vingt en
 * parallèle avant que la première ne peuple le cache.
 */
export async function versionedMediaUrls(
  paths: readonly string[],
  generation: string | undefined,
): Promise<Map<string, string>> {
  const unique = [...new Set(paths)];
  const resolved = await Promise.all(unique.map((p) => versionedMediaUrl(p, generation)));
  return new Map(unique.map((p, i) => [p, resolved[i] ?? p]));
}

/**
 * Extrait les chemins `/media/…` d'un jeu de valeurs de champs.
 *
 * Les champs à cardinalité multiple portent un tableau, d'où l'aplatissement.
 * Sert au préchauffage en tête de page, avant que les composants ne rendent.
 */
export function collectMediaPaths(fields: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const value of Object.values(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item.startsWith('/media/')) out.push(item);
    }
  }
  return out;
}
