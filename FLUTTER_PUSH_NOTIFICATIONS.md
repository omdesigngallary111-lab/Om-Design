# Flutter Push Notifications — New Design Published

How the Flutter Android/iOS apps receive a **push notification** when an admin publishes a new design (product) from the web admin panel.

Share this file with the Flutter developer. Companion doc: [`FLUTTER_API.md`](./FLUTTER_API.md).

---

## Status

| Piece | Where | Status |
|-------|-------|--------|
| `designs.push_notified_at` column | `supabase/migrations/030_design_push_notified.sql` | Built (run migration) |
| FCM HTTP v1 sender (OAuth + topic send) | `supabase/functions/_shared/fcm.ts` | Built |
| Edge Function `notify-new-design` | `supabase/functions/notify-new-design/index.ts` | Built (deploy) |
| Admin save → notify | `src/pages/admin/Products.jsx`, `src/lib/admin.js` (`notifyNewDesign`) | Built |
| Secret `FIREBASE_SERVICE_ACCOUNT_JSON` | Supabase Edge Function secrets | **To set** |
| Flutter: Firebase + topic subscribe + tap handling | Flutter repo | **Flutter developer** |

---

## How it works

```
Admin saves a product in web /admin/products
        ↓
designs row saved with is_active = true and push_notified_at = NULL
        ↓
Web calls Edge Function notify-new-design (admin JWT)
        ↓
Function atomically sets push_notified_at = now()  (once per design)
        ↓
FCM HTTP v1: one message to topic "new_designs"
        ↓
Every Flutter install subscribed to "new_designs" receives the push
        ↓
User taps → app opens design detail by slug
```

**Why a topic?** One FCM request per new design, no device-token table, and guests (not logged in) receive it too. FCM HTTP v1 sends one message per request, so a topic is the efficient way to broadcast.

---

## When a push is sent

| Admin action | Push? |
|--------------|-------|
| Create product as **Active** | Yes |
| Create product as **Draft** | No |
| Draft later switched to **Active** | Yes, once |
| Edit an already-announced active product | No |
| Designs that were already live before migration 030 | Never (backfilled as notified) |
| Deactivate then reactivate an announced product | No (already notified) |

If the FCM send fails, `push_notified_at` is reset to `NULL`, so the next save of that design retries. The product save itself never fails because of a push error — admin sees a warning toast instead.

---

## Notification contract (for Flutter)

| Item | Value |
|------|-------|
| FCM topic | `new_designs` |
| Android channel id | `new_designs` (create it in the app; otherwise Android uses the FCM fallback channel) |
| Title | `New design added` |
| Body | `<design name> is now available. Tap to view.` |
| Image | Design `thumbnail_url` (public URL) when present |

Data payload (all values are strings):

```json
{
  "type": "new_design",
  "design_id": "<uuid>",
  "slug": "<design-slug>"
}
```

Navigate using `data.slug` (same as storefront route `/designs/:slug`; load the design with `designs?slug=eq.<slug>` as in `FLUTTER_API.md`). Don't rely on the title/body text.

Full message the backend sends (FCM HTTP v1):

```json
{
  "message": {
    "topic": "new_designs",
    "notification": {
      "title": "New design added",
      "body": "Bridal Border is now available. Tap to view.",
      "image": "https://.../product-images/..."
    },
    "data": { "type": "new_design", "design_id": "<uuid>", "slug": "bridal-border" },
    "android": { "priority": "HIGH", "notification": { "channel_id": "new_designs" } },
    "apns": {
      "headers": { "apns-priority": "10" },
      "payload": { "aps": { "sound": "default", "mutable-content": 1 } },
      "fcm_options": { "image": "https://.../product-images/..." }
    }
  }
}
```

---

## Backend setup (web / Supabase maintainer)

### 1. Firebase service account → Supabase secret

1. Firebase Console → Project settings → **Service accounts** → **Generate new private key** (JSON).
2. Set it as an Edge Function secret (whole JSON as one value):

   ```bash
   supabase secrets set FIREBASE_SERVICE_ACCOUNT_JSON="$(cat path/to/service-account.json)"
   ```

   PowerShell:

   ```powershell
   supabase secrets set FIREBASE_SERVICE_ACCOUNT_JSON="$(Get-Content path\to\service-account.json -Raw)"
   ```

   Or paste it in Supabase Dashboard → Edge Functions → Secrets.

The Firebase project in this key **must be the same** project the Flutter apps use.

Never put this key in the web app, Flutter app, or git.

### 2. Run migration

```bash
supabase db push
```

Adds `designs.push_notified_at` and marks currently active designs as already notified.

### 3. Deploy the function

```bash
supabase functions deploy notify-new-design
```

JWT verification stays on (default). Only callers with `profiles.role = 'admin'` are allowed.

### 4. Edge Function API (reference)

```http
POST {SUPABASE_URL}/functions/v1/notify-new-design
Authorization: Bearer <admin access_token>
apikey: <SUPABASE_ANON_KEY>
Content-Type: application/json

{ "design_id": "<uuid>" }
```

Responses:

| Status | Body | Meaning |
|--------|------|---------|
| 200 | `{ "sent": true, "message_id": "projects/.../messages/..." }` | Push sent |
| 200 | `{ "sent": false, "skipped_reason": "already_notified" \| "inactive" \| "not_found" }` | Nothing to send |
| 401 / 403 | `{ "error": ... }` | Not signed in / not admin |
| 500 | `{ "error": "FIREBASE_SERVICE_ACCOUNT_JSON ..." }` | Secret missing or invalid |
| 502 | `{ "error": "Push not sent: ..." }` | FCM rejected; claim released for retry |

The web admin calls this automatically after saving an active, not-yet-announced product. Flutter apps do **not** call it.

---

## Flutter setup (Flutter developer)

### 1. Firebase project

1. Use the **same** Firebase project whose service account is in Supabase.
2. Android: register app with Flutter `applicationId`, add `google-services.json` to `android/app/`.
3. iOS: register app with bundle ID, add `GoogleService-Info.plist` to `ios/Runner/`.
4. iOS push (required):
   - Apple Developer: enable Push Notifications on the App ID
   - Create an APNs auth key (`.p8`) and upload it in Firebase → Project settings → Cloud Messaging → Apple app configuration
   - Xcode: **Push Notifications** capability + **Background Modes → Remote notifications**

Without the APNs key in Firebase, Android works but iOS receives nothing.

### 2. Packages

```yaml
dependencies:
  firebase_core: <current>
  firebase_messaging: <current>
  flutter_local_notifications: <current>  # show banners while app is in foreground
```

### 3. Init and subscribe

```dart
await Firebase.initializeApp();

final messaging = FirebaseMessaging.instance;
await messaging.requestPermission(); // iOS + Android 13+
await messaging.subscribeToTopic('new_designs');
```

- Subscribe on every app start (cheap and idempotent). No login needed.
- Optional: a settings toggle that calls `unsubscribeFromTopic('new_designs')`.
- Android: create notification channel `new_designs` (e.g. via `flutter_local_notifications`).

### 4. Handle messages

| App state | Behavior |
|-----------|----------|
| Foreground | `FirebaseMessaging.onMessage` → show local notification |
| Background | System shows notification; tap → `onMessageOpenedApp` |
| Terminated | System shows notification; tap → `getInitialMessage()` on launch |

```dart
void handleOpen(RemoteMessage m) {
  if (m.data['type'] == 'new_design' && m.data['slug'] != null) {
    // navigate to design detail for m.data['slug']
  }
}

FirebaseMessaging.onMessageOpenedApp.listen(handleOpen);
final initial = await FirebaseMessaging.instance.getInitialMessage();
if (initial != null) handleOpen(initial);
```

### Checklists

Android:
- [ ] `google-services.json` + Google Services Gradle plugin
- [ ] `POST_NOTIFICATIONS` permission requested (API 33+)
- [ ] Channel `new_designs` created
- [ ] Subscribed to `new_designs`

iOS:
- [ ] `GoogleService-Info.plist`
- [ ] APNs key uploaded to Firebase
- [ ] Push + Background remote notifications capabilities
- [ ] Permission requested; subscribed to `new_designs`

---

## Testing

1. Flutter app on a **physical device**, subscribed to `new_designs`.
2. Firebase Console → Messaging → send a test to topic `new_designs` (proves the app side).
3. Web admin → create a product with **Active** on → toast says “Product created. App users notified.”
4. Device receives the push; tap opens the right design.
5. Edit the same product → no second push.
6. Create a **Draft** → no push; switch to Active → one push.
7. If the toast says “app notification failed”, check Supabase → Edge Functions → `notify-new-design` logs (usually a missing/wrong secret or a different Firebase project).

---

## Not included

- Per-user targeting (would need a device-token table)
- Website banners, email, WhatsApp
- Capacitor web-shell push
