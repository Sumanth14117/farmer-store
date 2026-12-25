# Google OAuth manual production verification checklist

Use a non-production Google Cloud project and test accounts. Do not use
production user data.

## Configuration

- `GOOGLE_CLIENT_ID` is set to the production web client ID.
- `GOOGLE_CLIENT_SECRET` is set and stored only in the secret manager.
- `GOOGLE_CALLBACK_URL` matches the deployed callback exactly.
- `FRONTEND_BASE_URL` matches the deployed frontend origin.
- `CORS_ALLOWED_ORIGINS` includes only trusted origins.
- `DATABASE_CLIENT`, `DATABASE_URL`, and `DATABASE_SSL` are correct for production.
- `JWT_SECRET` and `MFA_ENCRYPTION_KEY` are strong and unique.

## Redirect URI

- The redirect URI registered in Google Cloud Console exactly matches
  `GOOGLE_CALLBACK_URL`.
- No trailing slash or scheme mismatch exists.
- HTTP is not used in production.

## State, nonce, and PKCE

- The authorization request includes a random state value.
- The state is validated on callback and rejected if missing or mismatched.
- PKCE code verifier and challenge are generated and validated.
- Nonce is generated, stored, and validated in the ID token.

## Signed ID-token validation

- The ID token signature is verified with Google's public keys.
- Issuer is `https://accounts.google.com`.
- Audience matches `GOOGLE_CLIENT_ID`.
- Token expiry is enforced.
- `email_verified` is checked before account linking or login.

## auth_time behavior

- `auth_time` is read from the ID token when present.
- Recent authentication is required for sensitive actions.
- Stale authentication is rejected for password, MFA, and Google unlink actions.

## Cross-site cookie behavior

- `fs_refresh` and `fs_csrf` cookies use the production `SameSite` and `Secure` settings.
- Cookies are scoped to `/api`.
- The OAuth relay sets and reads cookies correctly across the frontend and API origins.
- CSRF token matches between cookie and `X-CSRF-Token` header.

## MFA challenge and session establishment

- A Google login for an MFA-enabled account creates a gated session.
- TOTP verification completes the session.
- A Google login for a non-MFA account creates a complete session directly.
- Session cookies are set after successful verification.
- Revoked or expired sessions are rejected on the next protected request.
- Logout clears cookies and session state.

## Evidence to record

- Screenshots or logs of each successful and failed case.
- Exact callback URLs and response codes.
- Any mismatch between registered and configured redirect URIs.