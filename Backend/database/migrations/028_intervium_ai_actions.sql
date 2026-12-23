CREATE TABLE IF NOT EXISTS ai_user_settings (
    utilisateur_id BIGINT NOT NULL,
    entreprise_id BIGINT NOT NULL,
    mode VARCHAR(20) NOT NULL DEFAULT 'ask_each'
        CHECK (mode IN ('allow_all', 'ask_each', 'deny_all')),
    category_permissions JSONB NOT NULL DEFAULT '{"clients":true,"equipements":true,"interventions":true,"modeles":true,"documents":true,"equipe":true,"parametres":false}'::jsonb
        CHECK (jsonb_typeof(category_permissions) = 'object'),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (utilisateur_id, entreprise_id),
    FOREIGN KEY (utilisateur_id, entreprise_id)
        REFERENCES utilisateurs(id, entreprise_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_actions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entreprise_id BIGINT NOT NULL REFERENCES entreprises(id) ON DELETE CASCADE,
    utilisateur_id BIGINT NOT NULL,
    conversation_id BIGINT REFERENCES ai_conversations(id) ON DELETE SET NULL,
    tool_name VARCHAR(80) NOT NULL,
    category VARCHAR(40) NOT NULL,
    action_type VARCHAR(20) NOT NULL CHECK (action_type IN ('CREATE','UPDATE','DELETE','SEND','EXPORT')),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','EXECUTING','EXECUTED','FAILED','REJECTED','EXPIRED')),
    request JSONB NOT NULL,
    tool_call_id TEXT,
    result JSONB,
    error_message TEXT,
    confirmed_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (utilisateur_id, entreprise_id)
        REFERENCES utilisateurs(id, entreprise_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_actions_tool_call_unique
    ON ai_actions (entreprise_id, utilisateur_id, tool_call_id)
    WHERE tool_call_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ai_actions_user_history_idx
    ON ai_actions (entreprise_id, utilisateur_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_actions_pending_idx
    ON ai_actions (entreprise_id, utilisateur_id, status, created_at DESC)
    WHERE status = 'PENDING';
