/**
 * Tests de l'auth-worker — exécutés dans workerd, comme ceux du content-worker.
 *
 * Les migrations SQL réelles sont appliquées avant chaque fichier
 * (`test/setup.ts`) : les tests tournent sur le schéma de production, contrainte
 * d'unicité de l'e-mail comprise.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: './src/index.ts',
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(here, 'migrations')),
          // Secrets de test : jamais lus depuis .dev.vars, pour que les tests
          // ne dépendent pas de la configuration locale du développeur.
          JWT_SECRET: 'secret-de-test-uniquement',
          SETUP_TOKEN: '',
        },
      },
    })),
  ],
  test: {
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.spec.ts'],
  },
});
