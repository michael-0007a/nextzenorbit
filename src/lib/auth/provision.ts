import type { User } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Ensures the public.users + profiles rows exist for a signed-in Supabase user and syncs the
 * Google name/avatar. Shared by the web OAuth callback and POST /api/auth/bootstrap (native apps).
 * `create: false` never creates rows (returns "missing" instead).
 */
export async function provisionUser(user: User, { create }: { create: boolean }): Promise<"ok" | "missing" | "failed"> {
  const meta = user.user_metadata ?? {};
  const googleName = meta.full_name || meta.name || meta.given_name || "";
  const googleAvatar = meta.avatar_url || meta.picture || null;
  // Service role bypasses RLS (avoids the users-policy recursion).
  const admin = createAdminClient();

  const { data: existingUser, error: lookupError } = await admin.from("users").select("id").eq("id", user.id).maybeSingle();
  if (lookupError) return "failed";

  if (!existingUser) {
    if (!create) return "missing";
    if (!user.email) return "failed";
    const { error: userError } = await admin.from("users").insert({ id: user.id, email: user.email, role: "user" });
    // 23505: a concurrent sign-in created the row first; carry on as a returning user.
    if (userError && userError.code !== "23505") return "failed";
    if (!userError) {
      await admin.from("profiles").insert({
        user_id: user.id,
        full_name: googleName || user.email.split("@")[0] || "",
        avatar_url: googleAvatar,
        has_agreed_to_terms: false,
      });
      // Subscription creation is deferred until the application is approved.
      return "ok";
    }
  }

  // Returning user: sync name & avatar from Google
  const { data: profile } = await admin.from("profiles").select("full_name, avatar_url").eq("user_id", user.id).maybeSingle();
  if (profile) {
    const updates: Record<string, string> = {};
    // Update name if Google provides one and current name looks like email prefix
    const currentName = profile.full_name || "";
    const looksLikeEmailPrefix = !currentName || (currentName.match(/^[a-z0-9]+$/i) && currentName.length < 25);
    if (looksLikeEmailPrefix && googleName) updates.full_name = googleName;
    if (!profile.avatar_url && googleAvatar) updates.avatar_url = googleAvatar;
    if (Object.keys(updates).length > 0) await admin.from("profiles").update(updates).eq("user_id", user.id);
  }
  return "ok";
}
