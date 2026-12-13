/**
 * Supabase Middleware Helper
 *
 * Refreshes the auth session on every request by reading/writing cookies.
 * Used by the root middleware.ts.
 */

import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { sessionCookieOptions } from "@/lib/hosts";
import { bearerToken } from "@/lib/supabase/bearer";

export async function updateSession(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  // Discard inbound authorization summaries. Only our middleware may create one.
  requestHeaders.delete("x-orbit-access");
  requestHeaders.set("x-next-pathname", request.nextUrl.pathname);

  let supabaseResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  // A native app's bearer token replaces the cookie session entirely (no refresh, no Set-Cookie).
  const token = bearerToken(request.headers);
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: sessionCookieOptions(request.nextUrl.host),
      cookies: {
        getAll() {
          return token ? [] : request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({
            request: {
              headers: requestHeaders,
            },
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Refresh the session — IMPORTANT: do not remove.
  // getClaims verifies the JWT locally once Supabase asymmetric JWT signing keys are on (no network trip);
  // until then it falls back to the same Auth server check as getUser. Pages still call getUser, so a
  // revoked session is caught there.
  // getClaims throws (instead of returning an error) for an expired bearer token: treat it as signed out (401).
  const { data } = await supabase.auth.getClaims(token ?? undefined).catch(() => ({ data: null }));
  const claims = data?.claims;
  const user = claims?.sub ? { id: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined } : null;

  return { user, supabaseResponse };
}

