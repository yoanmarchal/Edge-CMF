/**
 * Freinage des tentatives de connexion (`[[ratelimits]]` LOGIN_RL : 5 par
 * minute et par clé, la clé étant le compte visé ou l'IP source).
 *
 * Régression visée : l'admin appelle `/login` par Service Binding, donc sans
 * `cf-connecting-ip` du navigateur. Toutes les tentatives tombaient dans la clé
 * `login-ip:inconnue` : cinq échecs de N'IMPORTE QUI bloquaient la connexion de
 * tout le back-office pendant une minute.
 *
 * Chaque test utilise ses propres e-mails et IP : l'état du limiteur est
 * partagé entre les tests d'un même fichier.
 */
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { CLIENT_IP_HEADER } from '@edge-cmf/shared-types';

/** Tentative avec un mauvais mot de passe ; renvoie le statut HTTP. */
async function attempt(email: string, ip?: string): Promise<number> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (ip !== undefined) headers[CLIENT_IP_HEADER] = ip;
  const res = await exports.default.fetch('http://auth.test/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ email, password: 'mauvais-mot-de-passe' }),
  });
  return res.status;
}

/** `n` tentatives sur des comptes DISTINCTS, pour ne solliciter que l'axe IP. */
async function attemptsOnDistinctAccounts(prefix: string, n: number, ip?: string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push(await attempt(`${prefix}${i}@example.test`, ip));
  return statuses;
}

describe('freinage par IP', () => {
  it('cinq échecs depuis une IP ne bloquent PAS une autre IP', async () => {
    await attemptsOnDistinctAccounts('a', 5, '203.0.113.1');
    expect(await attempt('a-suite@example.test', '203.0.113.1')).toBe(429);
    expect(await attempt('b0@example.test', '198.51.100.7')).toBe(401);
  });

  it('sans IP connue, les tentatives ne partagent pas une clé commune', async () => {
    const statuses = await attemptsOnDistinctAccounts('c', 7);
    expect(statuses.every((s) => s === 401)).toBe(true);
  });

  it('une valeur qui n’est pas une IP est ignorée, pas utilisée comme clé', async () => {
    const statuses = await attemptsOnDistinctAccounts('d', 7, 'pas-une-ip');
    expect(statuses.every((s) => s === 401)).toBe(true);
  });
});

describe('freinage par compte', () => {
  it('reste actif quelle que soit l’IP', async () => {
    const ips = ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4', '192.0.2.5'];
    for (const ip of ips) expect(await attempt('cible@example.test', ip)).toBe(401);
    expect(await attempt('cible@example.test', '192.0.2.6')).toBe(429);
  });
});
