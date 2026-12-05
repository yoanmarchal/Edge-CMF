/**
 * Erreurs de l'utilisateur, pas du serveur.
 *
 * 1. Slug déjà pris, terme inexistant : la contrainte D1 faisait échouer le
 *    batch, et le `catch` (POST) ou `app.onError` (PUT) masquait le tout en
 *    « Erreur interne du serveur (référence …) ». L'éditeur ne pouvait pas
 *    savoir que son slug était pris.
 * 2. `GET /api/types?expand=fields` injectait la liste COMPLÈTE des
 *    identifiants de types dans un `inArray` : au-delà de 100 types, D1
 *    dépassait sa limite de paramètres liés et le formulaire de contenu ne se
 *    chargeait plus (règle 10 de CLAUDE.md).
 */
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { nodeConstraintViolation } from '../src/constraints';

const BASE = 'http://content.test';

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return exports.default.fetch(
    `${BASE}${path}`,
    body === undefined
      ? { method }
      : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
  );
}

function nodePayload(slug: string, termIds: string[] = []): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    title: 'Contenu de test',
    slug,
    body: '',
    contentType: 'article',
    status: true,
    fields: {},
    termIds,
    paragraphs: [],
  };
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json()) as { error?: string };
  return body.error ?? '';
}

describe('contraintes D1 → erreurs 4xx lisibles', () => {
  it('POST avec un slug déjà pris : 409 qui nomme le slug', async () => {
    expect((await api('POST', '/api/nodes', nodePayload('contact'))).status).toBe(201);

    const res = await api('POST', '/api/nodes', nodePayload('contact'));
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error).toContain('contact');
    expect(error).not.toMatch(/interne|référence/i);
  });

  it('PUT qui renomme vers un slug déjà pris : 409', async () => {
    expect((await api('POST', '/api/nodes', nodePayload('a-propos'))).status).toBe(201);
    const autre = nodePayload('mentions');
    expect((await api('POST', '/api/nodes', autre)).status).toBe(201);

    const res = await api('PUT', `/api/nodes/${String(autre.id)}`, { slug: 'a-propos' });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain('a-propos');
  });

  it('PUT qui garde son propre slug n’est pas un conflit', async () => {
    const node = nodePayload('stable');
    expect((await api('POST', '/api/nodes', node)).status).toBe(201);
    const res = await api('PUT', `/api/nodes/${String(node.id)}`, { slug: 'stable', title: 'Renommé' });
    expect(res.status).toBe(200);
  });

  it('POST avec un terme inexistant : 400, et rien n’est écrit', async () => {
    const payload = nodePayload('avec-terme-fantome', [crypto.randomUUID()]);
    const res = await api('POST', '/api/nodes', payload);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).not.toMatch(/interne|référence/i);

    // Le batch est atomique : le nœud ne doit pas exister à moitié.
    expect((await api('GET', `/api/node/${String(payload.id)}`)).status).toBe(404);
  });

  it('PUT avec un terme inexistant : 400', async () => {
    const node = nodePayload('termes-put');
    expect((await api('POST', '/api/nodes', node)).status).toBe(201);
    const res = await api('PUT', `/api/nodes/${String(node.id)}`, {
      termIds: [crypto.randomUUID()],
    });
    expect(res.status).toBe(400);
  });
});

describe('nodeConstraintViolation — ne traduit QUE ce qu’elle reconnaît', () => {
  /**
   * Garde-fou de la règle 13 : une panne réelle ne doit pas être déguisée en
   * erreur de saisie (ni voir son message exposé). Seules les violations
   * connues sont traduites ; le reste doit retomber en 500 masquée.
   */
  it('renvoie null pour une erreur D1 non reconnue', () => {
    const panne = new Error('D1_ERROR: disk I/O error: SQLITE_IOERR');
    expect(nodeConstraintViolation(panne, 'x')).toBeNull();
    expect(nodeConstraintViolation(new Error('Network connection lost'), 'x')).toBeNull();
    expect(nodeConstraintViolation('pas une erreur', 'x')).toBeNull();
  });

  it('reconnaît la violation enveloppée par Drizzle (dans `cause`)', () => {
    const d1 = new Error('D1_ERROR: UNIQUE constraint failed: content_nodes.slug: SQLITE_CONSTRAINT');
    const wrapped = new Error('Failed query: insert into "content_nodes" …', { cause: d1 });
    expect(nodeConstraintViolation(wrapped, 'contact')?.kind).toBe('conflict');
  });
});

describe('GET /api/types?expand=fields — nombre de types non borné', () => {
  it('répond avec plus de 100 types de paragraphes', async () => {
    for (let i = 0; i < 105; i++) {
      const res = await api('POST', '/api/types', {
        id: `bloc_${i}`,
        label: `Bloc ${i}`,
        kind: 'paragraph',
      });
      expect(res.status, `création du type ${i}`).toBe(201);
    }

    const res = await api('GET', '/api/types?kind=paragraph&expand=fields');
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { id: string; fields: unknown[] }[] };
    expect(data.length).toBeGreaterThanOrEqual(105);
    // Les champs restent rattachés au bon type (le paragraphe semé en a).
    const text = data.find((t) => t.id === 'text_block');
    expect(text?.fields.length).toBeGreaterThan(0);
  });
});
