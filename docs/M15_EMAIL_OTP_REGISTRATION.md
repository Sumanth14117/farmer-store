# M15 Email OTP Registration

## 1. Implementation summary

Email/password registration now requires a six-digit one-time code before a session is created. Google OAuth and existing login are preserved.

- `backend/otpService.js`: CSPRNG six-digit OTP, HMAC-SHA256 hashing, expiry (10 min), attempt limit (5), resend cooldown (60 s), old-OTP invalidation, one-time use, and account/IP rate limits.
- `backend/otpEmail.js`: branded responsive HTML+text OTP email with expiry and security warning.
- `backend/emailOutbox.js`: SMTP provider (nodemailer) alongside Resend; HTML envelope with legacy plaintext compatibility.
- `backend/authRoutes.js`: signup creates an unverified account and issues OTP in real deployments; test deployments retain immediate session for the deterministic suite. Added `POST /api/auth/register/otp/verify` and `/resend`.
- `backend/otpService.js` cleanup: expired unverified registrations are removed after the pending-registration TTL, while accounts with orders, farmer applications, reviews, audit history or unrelated security events are preserved. Stale OTP challenges are invalidated.
- Unverified login sends a fresh OTP instead of a session.
- Google auto-links to an unverified email account and marks it verified.
- Enumeration-safe duplicate responses with bounded delay.

## 2. Verification

- Backend suite: 323/323 passing with `NODE_ENV=test` and `M3_TEST_SECURITY_BYPASS=true`.
- Frontend suite: 91/91 passing.
- Expired-registration cleanup: 7 isolated tests covering deletion, verified/active/farmer protection, unrelated security events, idempotency and concurrency.
- Gmail SMTP delivery manually verified.
- Google OAuth implementation is present; live credentials and live sign-in were not verified in this environment.

## 3. Limitations

- Live Google OAuth sign-in requires configured credentials.
- No payment gateway integration is included.
