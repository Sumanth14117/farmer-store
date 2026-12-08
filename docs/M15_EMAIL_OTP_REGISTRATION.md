# M15 Email OTP Registration

## 1. Implementation summary

Email/password registration now requires a six-digit one-time code before a session is created. Google OAuth and existing login are preserved.

- `backend/otpService.js`: CSPRNG six-digit OTP, HMAC-SHA256 hashing, expiry (10 min), attempt limit (5), resend cooldown (60 s), old-OTP invalidation, one-time use, and account/IP rate limits.
- `backend/otpEmail.js`: branded responsive HTML+text OTP email with expiry and security warning.
- `backend/emailOutbox.js`: SMTP provider (nodemailer) alongside Resend; HTML envelope with legacy plaintext compatibility.
- `backend/authRoutes.js`: signup creates an unverified account and issues OTP in real deployments; test deployments retain immediate session for the deterministic suite. Added `POST /api/auth/register/otp/verify` and `/resend`.
- Production requires `EMAIL_PROVIDER=resend` or `smtp`. Startup rejects `none`, and signup/resend/unverified-login fail closed with a generic 503 when delivery is not configured, so no unusable pending registration is written.
- `backend/otpService.js` verification always requires an active challenge and a matching code before success. An arbitrary code against an already-verified account is a generic invalid response; a verified account never receives a session from this endpoint.
- `backend/otpService.js` cleanup: expired unverified registrations are removed after the pending-registration TTL, while accounts with orders, farmer applications, reviews, audit history or unrelated security events are preserved. Stale OTP challenges are invalidated.
- Unverified login sends a fresh OTP instead of a session.
- Google auto-links to an unverified email account, marks it verified and invalidates outstanding OTP challenges.
- Enumeration-safe duplicate responses with bounded delay.

## 2. Verification

- Backend suite: 335/335 passing with `NODE_ENV=test` and `M3_TEST_SECURITY_BYPASS=true`.
- Frontend suite: 91/91 passing.
- Expired-registration cleanup: 7 isolated tests covering deletion, verified/active/farmer protection, unrelated security events, idempotency and concurrency.
- Gmail SMTP delivery manually verified.
- Google OAuth was manually verified locally: sign-in completes, an existing account with the same email is not automatically linked, and the user can sign in to that account and explicitly link Google from Profile / Account Security.
- OTP regression coverage includes valid, invalid, expired, exhausted, cooldown, concurrent, Google-verified and already-verified cases, plus production delivery fail-closed behavior.

## 3. Limitations

- Google OAuth production deployment and production-domain callback verification were not performed; credentials and provider configuration remain deployment-specific.
- No payment gateway integration is included.
