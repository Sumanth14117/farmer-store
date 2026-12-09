# M17 — PWA, Offline Support and Push Foundation

## Scope

M17 makes the web client installable, gives it a safe offline shell, makes the cart
reliable during network interruptions, and adds the storage and UI foundation for
user-controlled Web Push notifications.

## M17.1 — PWA foundation

- `frontend/public/manifest.webmanifest` declares the name, short name, start URL
  (`/store`), scope, standalone display, theme/background colors and icons.
- Icons are real PNG files in `frontend/public/icons`: 192x192, 512x512, a maskable
  512x512, and a 180x180 Apple touch icon.
- `frontend/index.html` links the manifest and Apple icon and uses
  `viewport-fit=cover`.
- `InstallPrompt` listens for `beforeinstallprompt`, shows an Install button and
  hides itself when the app already runs in standalone mode.
- Safe-area padding is applied to the navigation and main content.

Installation was not verified in a real browser during this implementation. The
manifest and icons are validated by automated tests; a manual install check on a
secure origin is still required.

## M17.2 — Service worker

`frontend/public/sw.js` uses versioned caches:

- `farmer-store-shell-v1` — application shell.
- `farmer-store-assets-v1` — same-origin static assets.
- `farmer-store-public-api-v1` — public catalogue responses.

Rules:

- Navigations use network first, then the cached `index.html`.
- Static assets use stale-while-revalidate.
- Public API reads use network first with a cached fallback.
- Requests with an `Authorization` header are never cached.
- Private API prefixes (`/api/auth`, `/api/admin`, `/api/farmer`, `/api/customer`,
  `/api/profile`, `/api/orders`, `/api/order-tracking`, `/api/notifications`) are
  never cached.
- On activation, caches outside the known set are deleted.
- The new worker waits until the page requests `SKIP_WAITING`; the page is not
  forced into a half-updated state.

## M17.3 — Offline storefront

Previously visited public catalogue pages and product details can be served from
the public API cache. When the browser is offline, `OfflineBanner` states that
saved information may be stale and offers a retry action. Stale prices and stock
are never presented as guaranteed current.

## M17.4 — Offline cart

- Cart contents persist in local storage under `cart`.
- `normalizeCart` removes invalid rows and merges duplicate product IDs.
- On load and when connectivity returns, the app fetches each offer and calls
  `reconcileCart`. The result updates prices, caps quantities to current stock and
  removes offers that are unavailable or gone.
- The cart page shows a notice when items were removed or changed.
- Checkout is disabled while offline. An offline cart is not an order and never
  reserves stock.

## M17.5 — Push notification foundation

- `GET /api/notifications/push/config` returns `{ enabled, publicKey }`. It is
  public and returns `enabled: false` without complete VAPID configuration.
- `POST /api/notifications/push/subscribe` requires authentication and validates
  the endpoint (HTTPS) and base64url keys before storing.
- `DELETE /api/notifications/push/subscribe` removes one subscription for the
  authenticated user.
- `GET /api/notifications/push/subscriptions` lists the user's subscriptions.
- Subscriptions are stored in `push_subscriptions` (migration 39) with a unique
  `(user_id, endpoint_hash)` pair.
- The Notifications page has a Push alerts section that shows unsupported,
  unconfigured, denied, available and subscribed states.

Configuration (`.env.example`, no real values):

```
PUSH_VAPID_PUBLIC_KEY=
PUSH_VAPID_PRIVATE_KEY=
PUSH_VAPID_SUBJECT=mailto:no-reply@example.com
```

Real delivery is **disabled**. The current release stores subscriptions and
exposes the config endpoint only. To enable delivery, add a Web Push sender
(for example a server-side `web-push` implementation), generate a VAPID key pair,
set the three variables above, and add delivery tests. No push message is sent or
claimed in this release.

## M17.6 — Notification events

Order notifications continue to use the existing in-app and email flow. A
`notifyPush` hook runs after an in-app notification is created, but it returns
`{ skipped: true, reason: "not_configured" }` until VAPID configuration and a
sender exist. Notification previews therefore contain no private data because no
push message is produced.

## M17.7 — Quality assurance

Automated coverage:

- Backend `test/m17-push.test.js`: public config, auth requirement, subscription
  validation, idempotent storage, listing, removal and disabled delivery hook.
- Frontend `test/pwaOffline.test.js`: manifest validity and real icons, index.html
  links, service-worker registration and cache versioning, private API exclusion,
  cart normalization/reconciliation and push state handling.

Run:

```
cd backend
NODE_ENV=test DEPLOYMENT_ENV=test M3_TEST_SECURITY_BYPASS=true npm test
npm run lint

cd ../frontend
npm test
npm run lint
npm run build

cd ../e2e
npm test
```

## Limitations

- Installation and offline behavior were not verified in a real browser here.
- Push delivery is not implemented; only subscription storage exists.
- Service workers require HTTPS or localhost.
- The service worker caches public catalogue reads; cached prices and stock can be
  stale while offline, and the UI says so.

## Remediation notes (audit A1–A12)

- **Offline checkout:** the submit handler checks connectivity itself, so Enter-key
  and programmatic submissions are rejected offline, not just the button.
- **Cache allowlist:** public API matching uses exact path segments. `/api/products`
  and `/api/products/<id>` are public; `/api/products/mine` and its descendants are
  private. API URLs are never static assets.
- **No-store:** the worker checks `Cache-Control: no-store` (and `private`) before
  storing a response. API product images therefore cannot stay in the asset cache.
- **Stale warning:** cached fallbacks get `X-Farmer-Store-Cache: stale` and post
  `FARMER_STORE_STALE_CACHE` to the page. The banner shows when the browser is
  offline or when a cached fallback was served.
- **Updates:** installation no longer calls `skipWaiting()`. A new worker waits for
  the page's `SKIP_WAITING` message; the update banner then reloads once on
  `controllerchange`.
- **Cart isolation:** each account uses `cart:user:<id>`; guests use `cart:guest`.
  A legacy `cart` value becomes the guest cart. Sign-out and session expiry switch
  to the guest key.
- **Push settings:** a bounded `getRegistration()` lookup replaces the never-ending
  `serviceWorker.ready` wait. A missing worker shows an unavailable state.
- **Push writes:** subscribe and unsubscribe use the existing write limiter.
- **Migration 39:** a rollback test injects a failure and checks that no version row
  or partial table remains.
- **Tests:** a `vm`-based service-worker harness exercises install, activate, cache
  privacy, no-store, stale fallback and navigation fallback. Push routes also have a
  real JWT-session test.

Push delivery is still disabled. The stored subscription endpoint and keys are
sensitive subscription data; they are kept server-side, scoped to the authenticated
user, and are not exposed by the list endpoint. A sender and valid VAPID keys are
required before any message can be delivered.
