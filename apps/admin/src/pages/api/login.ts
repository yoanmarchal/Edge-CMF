import type { APIRoute } from 'astro';
import { CLIENT_IP_HEADER, loginSchema } from '@edge-cmf/shared-types';
import { authClient, SESSION_COOKIE } from '../../lib/api';

export const POST: APIRoute = async ({ request, cookies, redirect }) => {
  const form = await request.formData();
  const parsed = loginSchema.safeParse({
    email: form.get('email'),
    password: form.get('password'),
  });
  if (!parsed.success) {
    return redirect('/?error=validation', 303);
  }

  // Appel RPC interne au micro-service d'authentification. L'IP du client est
  // transmise explicitement : par Service Binding, l'auth-worker ne la voit pas
  // et ne pourrait pas freiner par source (voir CLIENT_IP_HEADER).
  const clientIp = request.headers.get('cf-connecting-ip');
  const res = await authClient().login.$post(
    { json: parsed.data },
    { headers: clientIp !== null ? { [CLIENT_IP_HEADER]: clientIp } : {} },
  );
  if (res.status === 429) {
    // À distinguer d'un mauvais mot de passe : annoncer « identifiants
    // invalides » à quelqu'un de freiné le pousse à réessayer, donc à
    // prolonger le blocage.
    return redirect('/?error=tentatives', 303);
  }
  if (!res.ok) {
    return redirect('/?error=identifiants', 303);
  }

  const { token } = await res.json();
  cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/',
    maxAge: 60 * 60 * 8,
  });
  return redirect('/', 303);
};
