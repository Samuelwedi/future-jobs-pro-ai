-- Separate tenant-owned values do not alter any legacy project projections.
BEGIN;
CREATE TABLE IF NOT EXISTS project_setup_settings (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  deadline_date DATE,
  work_expectations TEXT CHECK (char_length(work_expectations) <= 2000),
  PRIMARY KEY (project_id, company_id)
);
CREATE INDEX IF NOT EXISTS project_setup_settings_company_idx ON project_setup_settings(company_id);
COMMIT;
