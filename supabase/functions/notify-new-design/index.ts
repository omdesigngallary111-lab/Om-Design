import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsPreflightResponse, jsonResponse } from "../_shared/cors.ts";
import { loadServiceAccount, sendToTopic } from "../_shared/fcm.ts";

/** Flutter apps subscribe to this topic; keep in sync with FLUTTER_PUSH_NOTIFICATIONS.md. */
const NEW_DESIGN_TOPIC = "new_designs";
const ANDROID_CHANNEL_ID = "new_designs";

serve(async (req) => {
  if (req.method === "OPTIONS") return corsPreflightResponse();
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Server not configured" }, 500);
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return jsonResponse({ error: "Unauthorized" }, 401);
  const { data: authData, error: authErr } = await supabase.auth.getUser(
    authHeader.slice("Bearer ".length),
  );
  if (authErr || !authData?.user) return jsonResponse({ error: "Unauthorized" }, 401);

  // Service role bypasses RLS, so the admin check must live here.
  const { data: callerProfile, error: profileErr } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", authData.user.id)
    .maybeSingle();
  if (profileErr) return jsonResponse({ error: profileErr.message }, 400);
  if (callerProfile?.role !== "admin") return jsonResponse({ error: "Forbidden" }, 403);

  const body = await req.json().catch(() => null);
  const designId = body?.design_id;
  if (!designId || typeof designId !== "string") {
    return jsonResponse({ error: "Missing or invalid design_id" }, 400);
  }

  const { account, error: configErr } = loadServiceAccount();
  if (!account) return jsonResponse({ error: configErr }, 500);

  // Atomic claim: only one caller can flip NULL → now(), so a design is announced once.
  const { data: design, error: claimErr } = await supabase
    .from("designs")
    .update({ push_notified_at: new Date().toISOString() })
    .eq("id", designId)
    .eq("is_active", true)
    .is("push_notified_at", null)
    .select("id, name, slug, thumbnail_url")
    .maybeSingle();
  if (claimErr) return jsonResponse({ error: claimErr.message }, 400);

  if (!design) {
    const { data: existing } = await supabase
      .from("designs")
      .select("is_active, push_notified_at")
      .eq("id", designId)
      .maybeSingle();
    const skipped_reason = !existing
      ? "not_found"
      : !existing.is_active
        ? "inactive"
        : "already_notified";
    return jsonResponse({ sent: false, skipped_reason });
  }

  const { name: messageId, error: sendErr } = await sendToTopic(account, {
    topic: NEW_DESIGN_TOPIC,
    title: "New design added",
    body: `${design.name} is now available. Tap to view.`,
    imageUrl: design.thumbnail_url,
    data: {
      type: "new_design",
      design_id: design.id,
      slug: design.slug,
    },
    androidChannelId: ANDROID_CHANNEL_ID,
  });

  if (sendErr) {
    // Release the claim so the next save can retry.
    await supabase.from("designs").update({ push_notified_at: null }).eq("id", design.id);
    return jsonResponse({ error: `Push not sent: ${sendErr}` }, 502);
  }

  return jsonResponse({ sent: true, message_id: messageId });
});
