-- +goose Up
ALTER TABLE attribute_definitions ADD COLUMN max_items integer CHECK (max_items BETWEEN 1 AND 100);

-- +goose Down
-- Refuses while collection definitions exist: dropping max_items would turn them into scalar
-- definitions over stored arrays, and a later Up could not tell which attributes were collections.
-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM attribute_definitions WHERE max_items IS NOT NULL) THEN
    RAISE EXCEPTION 'collection attribute definitions exist and would become scalar definitions; reset the local database deliberately instead';
  END IF;
END $$;
-- +goose StatementEnd
ALTER TABLE attribute_definitions DROP COLUMN max_items;
