/**
 * POST /api/auth/bootstrap — native apps call this once after every sign-in.
 *
 * Does for a native (Android) sign-in what /api/auth/callback does for the web: creates the
 * users + profiles rows for a first Google sign-in and syncs name/avatar. Returns the account
 * state so the app can route to onboarding, review, checkout or home. Exempt from the
 * approval/payment gate (it lives under /api/auth/).
 */

import { getCachedUser } from "@/lib/supabase/server";
import { provisionUser } from "@/lib/auth/provision";
import { accountAccessFor } from "@/lib/account-access";
import { rateLimit } from "@/lib/rate-limit";
import { apiError, apiSuccess, ERROR_CODES } from "@/types/api";

export async function POST(): Promise<Response> {
  const { user } = await getCachedUser();
  if (!user) return apiError(ERROR_CODES.UNAUTHORIZED, "Please sign in.", 401);
  const limited = await rateLimit("auth-bootstrap", user.id, 30, 900);
  if (limited) return limited;

  // Like the web, only Google sign-ins may create an account; email/password accounts are staff-created.
  const providers: unknown[] = user.app_metadata?.providers ?? [user.app_metadata?.provider];
  const result = await provisionUser(user, { create: providers.includes("google") });
  if (result === "missing") return apiError(ERROR_CODES.FORBIDDEN, "No Orbit account exists for this sign-in. Continue with Google to create one.", 403);
  if (result === "failed") return apiError(ERROR_CODES.INTERNAL_ERROR, "Account setup is temporarily unavailable. Please retry.", 503);

  try {
    const { application, service, role, subscription } = await accountAccessFor(user);
    return Response.json(apiSuccess({ application, service, role, subscription }), { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return apiError(ERROR_CODES.INTERNAL_ERROR, "Account status is temporarily unavailable. Please retry.", 503);
  }
}
