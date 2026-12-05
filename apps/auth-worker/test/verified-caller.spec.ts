/**
 * Identification de l'appelant des routes de gestion des comptes
 * (`resolveCaller`), dans ses deux modes :
 *
 * - JWT applicatif (`Authorization: Bearer`) — connexion par cookie ;
 * - compte vérifié par l'admin (`x-cmf-verified-caller`) — Cloudflare Access,
 *   où il n'existe aucun JWT applicatif.
 *
 * Régression visée : en mode Access, l'admin transmettait un jeton vide et
 * l'écran Utilisateurs refusait toutes les actions (403).
 *
 * Le point de sécurité central est que l'en-tête ne transmet que l'IDENTITÉ :
 * le rôle est relu en base. Plusieurs tests le vérifient directement en
 * modifiant la base entre deux appels.
 */
import { env, exports } from 'cloudflare:workers';
import { sign } from 'hono/jwt';
import { beforeEach, describe, expect, it } from 'vitest';
import { VERIFIED_CALLER_HEADER, type Role } from '@edge-cmf/shared-types';

const BASE = 'http://auth.test';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const EDITOR_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

async function insertUser(id: string, email: string, role: Role): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  )
    // Aucun test ne se connecte par mot de passe : le hachage est factice.
    .bind(id, email, 'sel:hachage', role, Math.floor(Date.now() / 1000))
    .run();
}

async function setRole(id: string, role: Role): Promise<void> {
  await env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, id).run();
}

/** JWT applicatif signé avec le secret de test, comme le fait `/login`. */
async function jwtFor(sub: string, email: string, role: Role): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign({ sub, email, role, iat: now, exp: now + 3600 }, env.JWT_SECRET, 'HS256');
}

function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return exports.default.fetch(
    `${BASE}${path}`,
    body === undefined
      ? { method, headers }
      : {
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
}

const asVerified = (id: string): Record<string, string> => ({ [VERIFIED_CALLER_HEADER]: id });

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM users').run();
  await insertUser(ADMIN_ID, 'admin@example.test', 'admin');
  await insertUser(EDITOR_ID, 'editor@example.test', 'editor');
  await insertUser(OTHER_ID, 'viewer@example.test', 'viewer');
});

describe('JWT applicatif — chemin d’origine inchangé', () => {
  it('un admin porteur d’un JWT liste les comptes', async () => {
    const token = await jwtFor(ADMIN_ID, 'admin@example.test', 'admin');
    const res = await call('GET', '/users', { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
  });

  it('un JWT non admin est refusé', async () => {
    const token = await jwtFor(EDITOR_ID, 'editor@example.test', 'editor');
    const res = await call('GET', '/users', { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(403);
  });
});

describe('compte vérifié par l’admin (Cloudflare Access)', () => {
  it('un admin identifié par son id liste les comptes', async () => {
    const res = await call('GET', '/users', asVerified(ADMIN_ID));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(3);
  });

  it('un compte non admin est refusé', async () => {
    const res = await call('GET', '/users', asVerified(EDITOR_ID));
    expect(res.status).toBe(403);
  });

  it('le rôle vient de la BASE : un admin rétrogradé perd ses droits immédiatement', async () => {
    expect((await call('GET', '/users', asVerified(ADMIN_ID))).status).toBe(200);
    await setRole(ADMIN_ID, 'viewer');
    expect((await call('GET', '/users', asVerified(ADMIN_ID))).status).toBe(403);
  });

  it('un compte supprimé est refusé', async () => {
    await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(ADMIN_ID).run();
    const res = await call('GET', '/users', asVerified(ADMIN_ID));
    expect(res.status).toBe(403);
  });

  it('un identifiant inconnu est refusé', async () => {
    const res = await call('GET', '/users', asVerified(UNKNOWN_ID));
    expect(res.status).toBe(403);
  });

  it('un identifiant qui n’est pas un UUID est refusé sans requête SQL', async () => {
    const res = await call('GET', '/users', asVerified("' OR 1=1 --"));
    expect(res.status).toBe(403);
  });

  it('peut changer le rôle d’un autre compte', async () => {
    const res = await call('PUT', `/users/${OTHER_ID}/role`, asVerified(ADMIN_ID), {
      role: 'editor',
    });
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT role FROM users WHERE id = ?')
      .bind(OTHER_ID)
      .first<{ role: string }>();
    expect(row?.role).toBe('editor');
  });

  it('l’identité transmise sert aussi aux garde-fous : impossible de se supprimer soi-même', async () => {
    const res = await call('DELETE', `/users/${ADMIN_ID}`, asVerified(ADMIN_ID));
    expect(res.status).toBe(400);
  });

  it('peut supprimer un autre compte', async () => {
    const res = await call('DELETE', `/users/${OTHER_ID}`, asVerified(ADMIN_ID));
    expect(res.status).toBe(200);
  });

  it('peut créer un compte via /register', async () => {
    const res = await call('POST', '/register', asVerified(ADMIN_ID), {
      email: 'nouveau@example.test',
      password: 'un-mot-de-passe-solide-42',
      role: 'viewer',
    });
    expect(res.status).toBeLessThan(300);
  });
});

describe('priorités et frontières', () => {
  /**
   * Un appel qui porte les deux formes est traité comme une connexion
   * applicative. Sans cette règle, un JWT invalide pourrait être « rattrapé »
   * par l'en-tête de confiance.
   */
  it('le JWT est prioritaire : un JWT invalide n’est pas rattrapé par l’en-tête', async () => {
    const res = await call('GET', '/users', {
      Authorization: 'Bearer jeton.invalide.signature',
      ...asVerified(ADMIN_ID),
    });
    expect(res.status).toBe(403);
  });

  it('/validate n’accepte que le JWT, jamais l’en-tête de confiance', async () => {
    const res = await call('GET', '/validate', asVerified(ADMIN_ID));
    expect(res.status).toBe(401);
  });
});
