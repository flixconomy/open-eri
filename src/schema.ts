/** The tables of the logic. All of them are append-only; a change is a new line. */
import { type Db } from "./db.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS logic_entry (
  seq bigserial PRIMARY KEY,
  kind text NOT NULL,
  code text,
  content jsonb NOT NULL,
  by text,
  source text,
  reason text,
  at text,
  package text,
  package_version text,
  hash text NOT NULL UNIQUE,
  recorded timestamptz NOT NULL DEFAULT now(),
  recorded_by text NOT NULL,
  origin_file text
);
CREATE INDEX IF NOT EXISTS logic_entry_kind_code ON logic_entry (kind, code);
ALTER TABLE logic_entry ADD COLUMN IF NOT EXISTS line text;
CREATE OR REPLACE FUNCTION logic_entry_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed, a reversal is a new entry', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS logic_entry_append_only ON logic_entry;
CREATE TRIGGER logic_entry_append_only BEFORE UPDATE OR DELETE ON logic_entry
  FOR EACH ROW EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_entry_no_truncate ON logic_entry;
CREATE TRIGGER logic_entry_no_truncate BEFORE TRUNCATE ON logic_entry
  FOR EACH STATEMENT EXECUTE FUNCTION logic_entry_append_only();
CREATE TABLE IF NOT EXISTS logic_package (
  package text NOT NULL,
  version text NOT NULL,
  title text,
  content jsonb NOT NULL,
  content_text text NOT NULL,
  manifest text,
  hash text NOT NULL,
  recorded timestamptz NOT NULL DEFAULT now(),
  recorded_by text NOT NULL,
  PRIMARY KEY (package, version)
);
CREATE TABLE IF NOT EXISTS logic_package_state (
  seq bigserial PRIMARY KEY,
  package text NOT NULL,
  version text,
  "on" boolean NOT NULL,
  reason text,
  by text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS logic_setting (
  seq bigserial PRIMARY KEY,
  key text NOT NULL,
  value jsonb NOT NULL,
  reason text,
  by text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS logic_package_append_only ON logic_package;
CREATE TRIGGER logic_package_append_only BEFORE UPDATE OR DELETE ON logic_package
  FOR EACH ROW EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_package_no_truncate ON logic_package;
CREATE TRIGGER logic_package_no_truncate BEFORE TRUNCATE ON logic_package
  FOR EACH STATEMENT EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_package_state_append_only ON logic_package_state;
CREATE TRIGGER logic_package_state_append_only BEFORE UPDATE OR DELETE ON logic_package_state
  FOR EACH ROW EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_package_state_no_truncate ON logic_package_state;
CREATE TRIGGER logic_package_state_no_truncate BEFORE TRUNCATE ON logic_package_state
  FOR EACH STATEMENT EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_setting_append_only ON logic_setting;
CREATE TRIGGER logic_setting_append_only BEFORE UPDATE OR DELETE ON logic_setting
  FOR EACH ROW EXECUTE FUNCTION logic_entry_append_only();
DROP TRIGGER IF EXISTS logic_setting_no_truncate ON logic_setting;
CREATE TRIGGER logic_setting_no_truncate BEFORE TRUNCATE ON logic_setting
  FOR EACH STATEMENT EXECUTE FUNCTION logic_entry_append_only();
`;

/** Creates the tables where they are missing. Safe to run again. */
export async function setup(db: Db): Promise<void> {
  for (const part of SCHEMA.split(/;\s*\n(?=CREATE|DROP|ALTER)/)) await db.query(part);
}
