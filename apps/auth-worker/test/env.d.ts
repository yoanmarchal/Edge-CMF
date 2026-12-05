/**
 * Typage de l'environnement de test (script global : aucun import/export à la
 * racine, condition pour augmenter le namespace `Cloudflare`).
 */
declare namespace Cloudflare {
  /** Bindings de wrangler.toml + ceux injectés par vitest.config.ts. */
  interface Env {
    DB: D1Database;
    JWT_SECRET: string;
    SETUP_TOKEN: string;
    TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
  }

  /** `exports.default` = le handler exporté par `main` (src/index.ts). */
  interface Exports {
    default: Fetcher;
  }
}
