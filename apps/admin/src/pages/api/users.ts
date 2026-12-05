import { z } from 'zod';
import { registerSchema, roleEnum } from '@edge-cmf/shared-types';
import { authClient, proxyResponse } from '../../lib/api';
import { callerHeaders, mutation, mutations, read } from '../../lib/handler';

const uuid = z.string().uuid();

/**
 * API JSON /api/users — gestion des comptes (adminOnly de bout en bout).
 * L'auth-worker revérifie lui-même l'appelant (JWT, ou compte Access vérifié)
 * et relit son rôle : d'où `callerHeaders` sur chaque appel.
 */
export const GET = read('admin', async ({ session }) =>
  proxyResponse(await authClient().users.$get(undefined, { headers: callerHeaders(session) })),
);

export const POST = mutations('admin', {
  create: mutation(registerSchema, (input, { session }) =>
    authClient().register.$post({ json: input }, { headers: callerHeaders(session) }),
  ),

  'set-role': mutation(z.object({ id: uuid, role: roleEnum }), ({ id, role }, { session }) =>
    authClient().users[':id'].role.$put(
      { param: { id }, json: { role } },
      { headers: callerHeaders(session) },
    ),
  ),

  delete: mutation(z.object({ id: uuid }), ({ id }, { session }) =>
    authClient().users[':id'].$delete({ param: { id } }, { headers: callerHeaders(session) }),
  ),
});
