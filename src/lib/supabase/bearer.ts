/**
 * Native apps (Android) send the Supabase access token as `Authorization: Bearer <jwt>`
 * instead of the browser session cookie. Only JWT-shaped values count; the token itself
 * is verified by Supabase (getClaims/getUser), never trusted here.
 */
export function bearerToken(headers: Headers): string | null {
  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(headers.get("authorization") ?? "");
  return match ? match[1] : null;
}
