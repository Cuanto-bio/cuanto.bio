import { redirect } from '@sveltejs/kit';
import { revokeToken } from '$lib/server/app-tokens';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ cookies }) => {
  const token = cookies.get('session');
  if (token) await revokeToken(token);
  cookies.delete('session', { path: '/' });
  cookies.delete('did', { path: '/' });
  redirect(302, '/');
};
