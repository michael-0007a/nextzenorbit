/**
 * OAuth Callback Route
 *
 * Handles the redirect from Supabase OAuth (Google).
 * Exchanges the auth code for a session, then redirects to /dashboard.
 * For new users: creates users, profiles, subscriptions rows.
 * For returning users: always syncs name/avatar from Google.
 */

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { provisionUser } from "@/lib/auth/provision";
import { getApplicationAccess } from "@/lib/onboarding";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const requestedNext = searchParams.get("next") ?? "/dashboard";
  const next = requestedNext.startsWith("/") && !requestedNext.startsWith("//") && !requestedNext.includes("\\") ? requestedNext : "/dashboard";

  if (!code) {
    return NextResponse.redirect(`${origin}/login?error=missing_code`);
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);

  if (error || !data.user) {
    console.error("OAuth callback error:", error?.message);
    return NextResponse.redirect(`${origin}/login?error=auth_failed`);
  }

  const user = data.user;
  if (await provisionUser(user, { create: true }) === "failed") {
    await supabase.auth.signOut();
    return NextResponse.redirect(`${origin}/login?error=registration_unavailable`);
  }

  const access = await getApplicationAccess(user);
  return NextResponse.redirect(`${origin}${access === "approved" ? next : "/onboarding"}`);
}
