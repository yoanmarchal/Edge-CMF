/**
 * Traduction des violations de contraintes D1 en erreurs de l'UTILISATEUR.
 *
 * Un slug déjà pris ou un terme supprimé entre-temps ne sont pas des pannes :
 * ce sont des saisies à corriger. Masqués en 500 par `reportServerError`, ils
 * devenaient « Erreur interne du serveur (référence …) » — l'éditeur n'avait
 * aucun moyen de savoir quoi changer.
 *
 * Pourquoi attraper l'erreur plutôt que vérifier avant d'écrire : une
 * vérification préalable (SELECT puis INSERT) laisse une fenêtre entre les
 * deux requêtes ; deux enregistrements simultanés du même slug passeraient
 * tous les deux le contrôle. La contrainte UNIQUE, elle, est atomique. On s'y
 * fie et on traduit son verdict.
 *
 * Seules les violations RECONNUES sont traduites. Toute autre erreur reste une
 * vraie 500, journalisée et masquée (règle 13 de CLAUDE.md).
 */

export type NodeConstraintViolation =
  | { readonly kind: 'conflict'; readonly error: string }
  | { readonly kind: 'invalid'; readonly error: string };

/**
 * Messages de l'erreur et de ses causes. Drizzle enveloppe l'erreur D1 dans sa
 * propre erreur (`cause`) : le message SQLite n'est pas forcément au premier
 * niveau.
 */
function messagesOf(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(' | ');
}

/**
 * Violation de contrainte lors de l'écriture d'un nœud, ou `null` si l'erreur
 * n'en est pas une (et doit alors rester une 500).
 *
 * Messages D1 reconnus (vérifiés dans workerd, voir `test/user-errors.spec.ts`) :
 * - `UNIQUE constraint failed: content_nodes.slug`
 * - `UNIQUE constraint failed: content_nodes.id`
 * - `FOREIGN KEY constraint failed` — D1 ne dit pas quelle clé. Les types de
 *   paragraphes étant validés avant le batch, il s'agit en pratique d'un terme
 *   inexistant ou supprimé entre l'affichage du formulaire et l'envoi.
 */
export function nodeConstraintViolation(
  error: unknown,
  slug: string | undefined,
): NodeConstraintViolation | null {
  const message = messagesOf(error);
  if (message.includes('UNIQUE constraint failed: content_nodes.slug')) {
    return {
      kind: 'conflict',
      error:
        slug !== undefined
          ? `Le slug « ${slug} » est déjà utilisé par un autre contenu`
          : 'Ce slug est déjà utilisé par un autre contenu',
    };
  }
  if (message.includes('UNIQUE constraint failed: content_nodes.id')) {
    return { kind: 'conflict', error: 'Ce contenu existe déjà' };
  }
  if (message.includes('FOREIGN KEY constraint failed')) {
    return {
      kind: 'invalid',
      error: "Un terme sélectionné n'existe pas ou a été supprimé entre-temps",
    };
  }
  return null;
}
