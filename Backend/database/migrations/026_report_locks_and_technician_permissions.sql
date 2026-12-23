ALTER TABLE utilisateurs
    ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '{"create_reports":true,"edit_own_reports":true,"edit_all_reports":false,"delete_reports":false,"delete_all_reports":false,"send_reports":true,"send_all_reports":false}'::jsonb;

ALTER TABLE interventions
    ADD COLUMN IF NOT EXISTS report_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS report_locked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS report_locked_by BIGINT REFERENCES utilisateurs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS interventions_report_lock_idx
    ON interventions (entreprise_id, report_locked_at)
    WHERE report_locked_at IS NOT NULL;
