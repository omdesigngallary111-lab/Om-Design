/**
 * Firebase Cloud Messaging HTTP v1 helpers.
 * Requires secret FIREBASE_SERVICE_ACCOUNT_JSON (full service account key JSON).
 * https://firebase.google.com/docs/cloud-messaging/send/v1-api
 */

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};

let cachedToken: { value: string; expiresAt: number } | null = null;

export function loadServiceAccount(): { account: ServiceAccount | null; error: string | null } {
  const raw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON");
  if (!raw) return { account: null, error: "FIREBASE_SERVICE_ACCOUNT_JSON is not set" };
  try {
    const parsed = JSON.parse(raw) as ServiceAccount;
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
      return { account: null, error: "FIREBASE_SERVICE_ACCOUNT_JSON is missing required fields" };
    }
    // Secrets pasted via some shells keep literal "\n" in the PEM.
    parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    return { account: parsed, error: null };
  } catch {
    return { account: null, error: "FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON" };
  }
}

function base64UrlFromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlFromString(value: string): string {
  return base64UrlFromBytes(new TextEncoder().encode(value));
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function getAccessToken(account: ServiceAccount): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt - 60 > nowSec) return cachedToken.value;

  const tokenUri = account.token_uri || DEFAULT_TOKEN_URI;
  const header = base64UrlFromString(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64UrlFromString(
    JSON.stringify({
      iss: account.client_email,
      scope: FCM_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const key = await importPrivateKey(account.private_key);
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
  );
  const assertion = `${unsigned}.${base64UrlFromBytes(signature)}`;

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw new Error(json?.error_description || json?.error || "Failed to get Google access token");
  }

  cachedToken = {
    value: json.access_token,
    expiresAt: nowSec + Number(json.expires_in || 3600),
  };
  return cachedToken.value;
}

export type TopicMessage = {
  topic: string;
  title: string;
  body: string;
  imageUrl?: string | null;
  /** FCM data values must be strings. */
  data: Record<string, string>;
  androidChannelId?: string;
};

/** Sends one message to an FCM topic. Returns the FCM message name on success. */
export async function sendToTopic(
  account: ServiceAccount,
  msg: TopicMessage,
): Promise<{ name: string | null; error: string | null }> {
  try {
    const accessToken = await getAccessToken(account);
    const image = msg.imageUrl || undefined;

    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            topic: msg.topic,
            notification: { title: msg.title, body: msg.body, ...(image ? { image } : {}) },
            data: msg.data,
            android: {
              priority: "HIGH",
              notification: {
                ...(msg.androidChannelId ? { channel_id: msg.androidChannelId } : {}),
              },
            },
            apns: {
              headers: { "apns-priority": "10" },
              payload: { aps: { sound: "default", "mutable-content": 1 } },
              ...(image ? { fcm_options: { image } } : {}),
            },
          },
        }),
      },
    );

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { name: null, error: json?.error?.message || `FCM request failed (${res.status})` };
    }
    return { name: json?.name ?? null, error: null };
  } catch (err) {
    return { name: null, error: err instanceof Error ? err.message : "FCM request failed" };
  }
}
