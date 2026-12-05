import type { AstroCookies } from 'astro';
import { env } from 'cloudflare:workers';
import type { UserContext } from '@edge-cmf/shared-types';
import { authClient, SESSION_COOKIE } from './api';
import { accessConfig, accessEmail, resolveAccessUser } from './access';
import { routes } from './routes';

/**
 * Comment l'utilisateur a été authentifié — et donc comment le présenter aux
 * workers internes qui revérifient l'appelant (voir `callerHeaders`).
 *
 * - `jwt` : connexion applicative, le jeton du cookie est relayé tel quel.
 * - `access` : Cloudflare Access, aucun JWT applicatif n'existe. L'identité a
 *   déjà été vérifiée ici (assertion signée + résolution en base) ; on la
 *   transmet par identifiant de compte.
 */
export type Credential =
  | { readonly kind: 'jwt'; readonly token: string }
  | { readonly kind: 'access' };

export interface Session {
  readonly user: UserContext;
  readonly credential: Credential;
}

/**
 * Identifie l'utilisateur courant.
 *
 * Deux voies, dans cet ordre :
 *
 * 1. **Cloudflare Access**, si `CF_ACCESS_TEAM_DOMAIN` et `CF_ACCESS_AUD` sont
 *    configurés. L'authentification a déjà eu lieu en amont : on vérifie
 *    l'assertion signée puis on résout l'e-mail vers un compte en base pour en
 *    tirer le rôle. Aucun PBKDF2, donc compatible avec les 10 ms de CPU du plan
 *    gratuit (voir `access.ts`).
 * 2. **Cookie de session applicatif**, sinon. Chemin d'origine, intact.
 *
 * Le repli n'est pas un contournement : si Access est configuré mais que
 * l'assertion est absente ou invalide, on refuse — on ne retombe pas sur le
 * cookie. Sans quoi il suffirait de retirer un en-tête pour choisir son mode
 * d'authentification.
 */
export async function getSessionUser(
  cookies: AstroCookies,
  request: Request,
): Promise<Session | null> {
  const access = accessConfig(env as unknown as Record<string, unknown>);
  if (access !== null) {
    const email = await accessEmail(request, access);
    if (email === null) return null;
    const user = await resolveAccessUser(email);
    if (user === null) return null;
    return { user, credential: { kind: 'access' } };
  }

  const token = cookies.get(SESSION_COOKIE)?.value;
  if (token === undefined || token.length === 0) return null;
  const res = await authClient().validate.$get(undefined, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const { user } = await res.json();
  return { user, credential: { kind: 'jwt', token } };
}

/** Rôles autorisés à créer/modifier du contenu. */
export function canWrite(user: UserContext | null | undefined): boolean {
  return user != null && (user.role === 'admin' || user.role === 'editor');
}

/**
 * Garde d'accès des PAGES, pendant de `requireApiSession` pour l'API.
 *
 * Les 17 pages recopiaient la même séquence de redirections, avec trois
 * variantes qui divergeaient : certaines renvoyaient `/?error=droits`,
 * d'autres `/` tout court (l'utilisateur ne savait alors pas pourquoi il
 * avait été renvoyé). La politique vit désormais ici, à un seul endroit.
 *
 * Usage en tête de page :
 * ```ts
 * const session = await requirePage(Astro, { adminOnly: true });
 * if (session instanceof Response) return session;
 * ```
 */
export async function requirePage(
  astro: { cookies: AstroCookies; request: Request; redirect: (path: string) => Response },
  opts: { adminOnly?: boolean; writeOnly?: boolean } = {},
): Promise<Session | Response> {
  const session = await getSessionUser(astro.cookies, astro.request);
  // Non connecté : retour à l'écran de connexion, sans message — ce n'est
  // pas un refus de droits, juste une session absente ou expirée.
  if (session === null) return astro.redirect(routes.dashboard);

  const denied =
    (opts.adminOnly === true && session.user.role !== 'admin') ||
    (opts.writeOnly === true && !canWrite(session.user));
  if (denied) return astro.redirect(`${routes.dashboard}?error=droits`);

  return session;
}

/**
 * Garde d'accès pour l'API JSON /api/* consommée par les îlots Preact
 * (client:only — l'admin n'a pas de SSR de contenu, mais cette vérification
 * de session reste nécessairement côté serveur : le cookie est httpOnly).
 * Retourne directement une Response 401/403 prête à renvoyer, ou la session.
 */
export async function requireApiSession(
  cookies: AstroCookies,
  request: Request,
  opts: { adminOnly?: boolean; writeOnly?: boolean } = {},
): Promise<Session | Response> {
  const session = await getSessionUser(cookies, request);
  if (session === null) {
    return Response.json({ success: false, error: 'Non authentifié' }, { status: 401 });
  }
  if (opts.adminOnly === true && session.user.role !== 'admin') {
    return Response.json({ success: false, error: 'Non autorisé' }, { status: 403 });
  }
  if (opts.writeOnly === true && !canWrite(session.user)) {
    return Response.json({ success: false, error: 'Non autorisé' }, { status: 403 });
  }
  return session;
}
