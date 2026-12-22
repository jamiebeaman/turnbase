-- Turnbase v2: uploading an externally-created invoice.
--
-- An uploaded invoice stays in the invoices table rather than a separate
-- one (unlike uploaded contracts, coming in a later migration) — nullable
-- number/snapshot_json/etc. already accommodate a row with no line items,
-- so tax.js sees it without a second query path. It's issued the moment
-- it's uploaded (there's nothing to draft — the real invoice already
-- exists outside this app) and never allocates a number from the gapless
-- generated sequence: number/number_year/number_sequence stay NULL
-- forever, and the contractor's own reference for it (whatever the
-- external invoice is actually numbered) goes in external_number instead.
-- invoices.issueInvoice() and getRenderData() both refuse on
-- source='uploaded' — there's nothing to allocate a number for or render;
-- the stored file is served directly instead (see invoices.js).
--
-- file_path/file_mime_type/original_filename mirror lore's own file
-- columns (schema/002-lore.sql) — same content-addressed storage
-- mechanism (src/core/documents.js), rooted at paths.outDir instead of
-- paths.loreDir.

ALTER TABLE invoices ADD COLUMN source TEXT NOT NULL DEFAULT 'generated'
  CHECK (source IN ('generated', 'uploaded'));
ALTER TABLE invoices ADD COLUMN external_number TEXT;
ALTER TABLE invoices ADD COLUMN file_path TEXT;
ALTER TABLE invoices ADD COLUMN file_mime_type TEXT;
ALTER TABLE invoices ADD COLUMN original_filename TEXT;
