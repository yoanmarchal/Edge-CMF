import { verifyWithJwks } from 'hono/jwt';
import { roleEnum, type UserContext } from '@edge-cmf/shared-types';
import { authClient } from './api';

/**
 * Cloudflare Access devant l'admin — authentification hors application.
 *
 * ## Pourquoi
 *
 * Le plan gratuit plafonne à **10 ms de CPU par requête**. `derive()` fait
 * 100 000 itérations PBKDF2 par tentative de connexion, très au-dessus de cette
 * limite : la connexion à l'admin est donc *structurellement impossible* en mode
 * gratuit. Baisser les itérations affaiblirait le hachage (100 000 est déjà sous
 * la recommandation OWASP de 600 000) — ce serait payer en sécurité ce qu'on
 * refuse de payer en abonnement.
 *
 * Access déplace l'authentification en amont, dans l'infrastructure : le Worker
 * reçoit une assertion signée et ne calcule plus aucun hachage.
 *
 * ## Ce qui est conservé
 *
 * Access fournit l'AUTHENTIFICATION (« qui est-ce ? »), pas l'AUTORISATION
 * (« qu'a-t-il le droit de faire ? »). Le RBAC reste donc entièrement en base :
 * l'e-mail vérifié par Access est résolu vers la table `users` pour en tirer le
 * rôle. Un utilisateur inconnu de la base est refusé, même authentifié par
 * Access — sans quoi n'importe quel membre de l'organisation deviendrait
 * administrateur.
 *
 * Conséquence : l'auth-worker, la table `users` et les rôles restent en place et
 * fonctionnels. La bascule est réversible, et le CMF reste utilisable hors
 * Cloudflare Access.
 *
 * ## Sécurité — les deux pièges
 *
 * 1. **Ne jamais faire confiance à `Cf-Access-Authenticated-User-Email` seul.**
 *    C'est un en-tête, donc falsifiable par quiconque atteint le Worker sans
 *    passer par Access. Seule la signature du JWT fait foi.
 * 2. **Épingler l'algorithme et l'audience.** `allowedAlgorithms: ['RS256']`
 *    ferme la confusion d'algorithme ; `aud` garantit que le jeton a bien été
 *    émis pour CETTE application Access et pas pour une autre du même compte.
 *
 * Défense en profondeur indispensable côté configuration : `workers_dev = false`
 * sur l'admin, pour que le Worker ne soit joignable QUE par l'hôte protégé.
 * Sinon l'URL `*.workers.dev` contourne Access de bout en bout.
 */

/** En-tête posé par Access, porteur de l'assertion signée. */
const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

export interface AccessConfig {
  /** Domaine d'équipe, ex. `mon-org` pour `mon-org.cloudflareaccess.com`. */
  readonly teamDomain: string;
  /** Tag AUD de l'application Access (dashboard Zero Trust). */
  readonly aud: string;
}

/**
 * Lit la configuration Access depuis l'environnement.
 * Retourne `null` si elle est absente ou incomplète — l'admin retombe alors sur
 * l'authentification applicative. Une configuration à moitié renseignée ne doit
 * PAS activer un demi-Access.
 */
export function accessConfig(env: Record<string, unknown>): AccessConfig | null {
  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  const aud = env.CF_ACCESS_AUD;
  if (typeof teamDomain !== 'string' || teamDomain.length === 0) return null;
  if (typeof aud !== 'string' || aud.length === 0) return null;
  return { teamDomain, aud };
}

/** Charge utile minimale attendue dans l'assertion Access. */
interface AccessClaims {
  readonly email: string;
}

function readEmail(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const email = (payload as { email?: unknown }).email;
  return typeof email === 'string' && email.includes('@') ? email : null;
}

/**
 * Vérifie l'assertion Access et renvoie l'e-mail authentifié.
 *
 * La vérification (signature RS256 contre le JWKS de l'équipe, `iss`, `aud`,
 * `exp`, `nbf`) est déléguée à `verifyWithJwks` de Hono : écrire soi-même de la
 * validation JWT est le meilleur moyen d'introduire un contournement.
 */
export async function accessEmail(
  request: Request,
  config: AccessConfig,
): Promise<string | null> {
  const token = request.headers.get(ACCESS_JWT_HEADER);
  if (token === null || token.length === 0) return null;

  const issuer = `https://${config.teamDomain}.cloudflareaccess.com`;
  try {
    const payload = await verifyWithJwks(token, {
      jwks_uri: `${issuer}/cdn-cgi/access/certs`,
      verification: { iss: issuer, aud: config.aud },
      allowedAlgorithms: ['RS256'],
    });
    return readEmail(payload);
  } catch (error: unknown) {
    // Jeton absent, expiré, mal signé, ou destiné à une autre application :
    // tous ces cas se traitent pareil — refus. On journalise pour distinguer
    // une mauvaise configuration d'une tentative.
    console.error({ event: 'access.jwt_verification_failed', error: String(error) });
    return null;
  }
}

/**
 * Résout l'e-mail authentifié par Access vers un utilisateur de la base.
 *
 * C'est ICI que l'autorisation reste applicative : être authentifié par Access
 * ne confère aucun droit tant que le compte n'existe pas en base avec un rôle.
 * Sans ce garde-fou, tout membre de l'organisation deviendrait administrateur.
 *
 * La table `users` appartient à l'auth-worker : on ne la lit pas d'ici, on lui
 * demande. Le trajet passe par un Service Binding, donc jamais par le réseau
 * public.
 */
export async function resolveAccessUser(email: string): Promise<UserContext | null> {
  const res = await authClient().access.resolve.$post({ json: { email } });
  if (!res.ok) return null;
  const body = await res.json();
  if (!body.success) return null;

  const role = roleEnum.safeParse(body.user.role);
  if (!role.success) {
    console.error({ event: 'access.unknown_role', email, role: body.user.role });
    return null;
  }
  return { sub: body.user.id, email: body.user.email, role: role.data };
}
