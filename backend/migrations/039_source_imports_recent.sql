-- +goose Up
-- The operator reconciliation list reads the 100 most recently updated imports across sources (#38).
-- Without this index each read sorts the whole import history, which is never pruned.
CREATE INDEX source_imports_recent ON source_imports (updated_at DESC, id);

-- +goose Down
DROP INDEX source_imports_recent;
