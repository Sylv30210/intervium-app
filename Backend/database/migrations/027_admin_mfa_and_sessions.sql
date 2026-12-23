ALTER TABLE utilisateurs
    ADD COLUMN IF NOT EXISTS totp_setup_token_hash TEXT,
    ADD COLUMN IF NOT EXISTS totp_setup_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS totp_pending_secret_chiffre TEXT,
    ADD COLUMN IF NOT EXISTS totp_pending_expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY,
    utilisateur_id BIGINT NOT NULL,
    entreprise_id BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    user_agent TEXT,
    ip_address INET,
    CONSTRAINT user_sessions_user_tenant_fk
        FOREIGN KEY (utilisateur_id, entreprise_id)
        REFERENCES utilisateurs(id, entreprise_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS user_sessions_active_user_idx
    ON user_sessions(utilisateur_id, entreprise_id, expires_at DESC)
    WHERE revoked_at IS NULL;
