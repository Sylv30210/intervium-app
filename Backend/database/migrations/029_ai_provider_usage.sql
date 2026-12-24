ALTER TABLE ai_usage
    ADD COLUMN IF NOT EXISTS tentative INTEGER NOT NULL DEFAULT 1 CHECK (tentative > 0),
    ADD COLUMN IF NOT EXISTS resultat VARCHAR(12) NOT NULL DEFAULT 'SUCCESS' CHECK (resultat IN ('SUCCESS', 'FAILED')),
    ADD COLUMN IF NOT EXISTS upstream_status INTEGER,
    ADD COLUMN IF NOT EXISTS code_erreur VARCHAR(80),
    ADD COLUMN IF NOT EXISTS prompt_tokens BIGINT CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
    ADD COLUMN IF NOT EXISTS candidate_tokens BIGINT CHECK (candidate_tokens IS NULL OR candidate_tokens >= 0),
    ADD COLUMN IF NOT EXISTS total_tokens BIGINT CHECK (total_tokens IS NULL OR total_tokens >= 0),
    ADD COLUMN IF NOT EXISTS thoughts_tokens BIGINT CHECK (thoughts_tokens IS NULL OR thoughts_tokens >= 0),
    ADD COLUMN IF NOT EXISTS cached_tokens BIGINT CHECK (cached_tokens IS NULL OR cached_tokens >= 0);

CREATE INDEX IF NOT EXISTS ai_usage_user_date_idx
    ON ai_usage (entreprise_id, utilisateur_id, created_at DESC);
