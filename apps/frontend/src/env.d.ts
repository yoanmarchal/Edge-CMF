/// <reference types="astro/client" />

/**
 * Interface minimale d'un Service Binding Cloudflare.
 * Structurellement compatible avec `Fetcher`, sans importer
 * @cloudflare/workers-types (évite les conflits avec lib DOM côté Astro).
 */
interface InternalFetcher {
  fetch: typeof fetch;
}

/**
 * Depuis Astro 6/@astrojs/cloudflare v13+, `Astro.locals.runtime` est
 * supprimé : les bindings s'accèdent via `import { env } from 'cloudflare:workers'`,
 * typé contre ce namespace global `Cloudflare.Env` (et non plus un `Env`
 * local threadé à travers `locals`).
 */
/**
 * Interface minimale d'un namespace KV (lecture seule côté front).
 * `cacheTtl` demande à KV de conserver la valeur dans le POP — minimum 30 s
 * imposé par la plateforme.
 */
interface InternalKV {
  get(key: string, options?: { cacheTtl?: number }): Promise<string | null>;
}

/**
 * R2 en LECTURE SEULE. Le front binde le bucket pour servir `/media/*` sans
 * passer par le media-worker (un saut interne de moins par fichier),
 * mais il n'a aucun moyen d'écrire : ni `put`, ni `delete` dans ce type. Les
 * mutations restent l'apanage du media-worker, appelé par l'admin.
 *
 * Déclarations minimales, comme pour le reste de ce fichier : importer
 * `@cloudflare/workers-types` ici redéfinirait `Request`/`Response`/`fetch` dans
 * une saveur workerd qui entre en conflit avec la lib DOM utilisée par Astro.
 */
interface R2HTTPMetadata {
  contentType?: string;
}

interface R2Range {
  offset: number;
  length?: number;
}

declare abstract class R2Object {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
  readonly httpEtag: string;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  writeHttpMetadata(headers: Headers): void;
}

declare abstract class R2ObjectBody extends R2Object {
  readonly body: ReadableStream | null;
}

interface ReadOnlyR2Bucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, options?: { range?: R2Range }): Promise<R2ObjectBody | null>;
}

declare namespace Cloudflare {
  interface Env {
    readonly CONTENT_WORKER: InternalFetcher;
    readonly MEDIA: ReadOnlyR2Bucket;
    readonly CACHE_KV: InternalKV;
  }
}

/** L'API Cache Workers expose `caches.default`, absent des types DOM. */
interface CacheStorage {
  readonly default: Cache;
}

/**
 * Déclaration minimale du module virtuel `cloudflare:workers` (fourni par le
 * runtime Workers). On évite d'importer tout `@cloudflare/workers-types` :
 * ce paquet redéfinit `Request`/`Response`/`fetch` dans une saveur workerd
 * qui entre en conflit avec la lib DOM utilisée par Astro/TypeScript ici.
 */
declare module 'cloudflare:workers' {
  export const env: Cloudflare.Env;

  /**
   * Prolonge l'exécution après l'envoi de la réponse (jusqu'à 30 s).
   * Remplace `ctx.waitUntil` : `Astro.locals.runtime` ayant disparu, c'est le
   * seul accès au contexte d'exécution depuis un middleware Astro.
   */
  export function waitUntil(promise: Promise<unknown>): void;
}

/**
 * Données posées par le middleware pour le rendu.
 * `activeTheme` est résolu AVANT le rendu : le middleware doit savoir si la
 * page sera dégradée (thème de repli) avant que ses en-têtes ne partent.
 */
declare namespace App {
  interface Locals {
    activeTheme?: string;
    /**
     * Version du tag `media` utilisée dans la signature de la page. Sert de
     * génération au cache des URLs `?v=` (`media-versions.ts`) : la page et ses
     * URLs de médias sont toujours calculées sur la même version.
     */
    mediaVersion?: string;
  }
}
