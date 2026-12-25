ALTER TABLE google_reauth_flows DROP CONSTRAINT chk_google_reauth_flows_01;
ALTER TABLE google_reauth_flows ADD CONSTRAINT chk_google_reauth_flows_01
  CHECK (operation IN ('set_password','mfa_setup','mfa_disable'));
ALTER TABLE google_reauth_proofs DROP CONSTRAINT chk_google_reauth_proofs_01;
ALTER TABLE google_reauth_proofs ADD CONSTRAINT chk_google_reauth_proofs_01
  CHECK (operation IN ('set_password','mfa_setup','mfa_disable'));

ALTER TABLE users ADD COLUMN mfa_setup_session_id TEXT;
ALTER TABLE users ADD COLUMN mfa_setup_expires_at TIMESTAMPTZ;
