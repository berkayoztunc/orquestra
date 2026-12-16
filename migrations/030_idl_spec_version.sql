-- 030: Codama spec version on idl_versions.
--
-- `idl_spec_version` holds the Codama spec version a Codama IDL declares on its
-- rootNode (`"1.x.y"` for Codama v1, `"2.x.y"` for Codama v2). NULL for Anchor IDLs.
-- The IDL itself is never modified; this is metadata read from it.
--
-- Triggers fill it on every insert / idl_json update, so no write path has to know
-- about it (several insert paths exist: upload, re-upload, ingest, PMP sync,
-- verified import). They also set `idl_standard = 'codama'` for Codama IDLs, which
-- some older paths left at the 'anchor' default.

ALTER TABLE idl_versions ADD COLUMN idl_spec_version TEXT;

CREATE TRIGGER IF NOT EXISTS idl_versions_codama_spec_ai
AFTER INSERT ON idl_versions
WHEN json_valid(NEW.idl_json)
  AND json_extract(NEW.idl_json, '$.kind') = 'rootNode'
  AND json_extract(NEW.idl_json, '$.standard') = 'codama'
BEGIN
  UPDATE idl_versions
  SET idl_spec_version = json_extract(NEW.idl_json, '$.version'),
      idl_standard = 'codama'
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS idl_versions_codama_spec_au
AFTER UPDATE OF idl_json ON idl_versions
WHEN json_valid(NEW.idl_json)
  AND json_extract(NEW.idl_json, '$.kind') = 'rootNode'
  AND json_extract(NEW.idl_json, '$.standard') = 'codama'
BEGIN
  UPDATE idl_versions
  SET idl_spec_version = json_extract(NEW.idl_json, '$.version'),
      idl_standard = 'codama'
  WHERE id = NEW.id;
END;

-- Backfill existing Codama rows.
UPDATE idl_versions
SET idl_spec_version = json_extract(idl_json, '$.version'),
    idl_standard = 'codama'
WHERE json_valid(idl_json)
  AND json_extract(idl_json, '$.kind') = 'rootNode'
  AND json_extract(idl_json, '$.standard') = 'codama';
