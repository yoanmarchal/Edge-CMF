import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll } from 'vitest';

/**
 * Applique les migrations D1 réelles avant chaque fichier de test
 * (`vitest-pool-workers` isole le stockage par fichier).
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
