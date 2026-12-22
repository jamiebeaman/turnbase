-- Turnbase v2: quest billing mode (hourly rate or flat fee)
--
-- A quest's billing preference — same "hourly vs flat" split contracts
-- already have (schema/005-contracts.sql), applied to the quest itself so
-- generate-invoice and the contract dialog's autofill both have somewhere
-- to read it from. billing_mode defaults to 'hourly' so every existing
-- quest keeps its current behavior (default_rate_cents already existed
-- and already meant "hourly rate"); flat_fee_cents is new and unused
-- until a quest is actually switched to flat.
--
-- Cross-column exclusivity (a flat quest needs a fee; an hourly quest
-- doesn't use one) can't be expressed as a column-level CHECK the way
-- flat_fee_cents' own "positive if present" rule can — SQLite only
-- allows a CHECK on an ADDed column to reference that column itself, not
-- others. That exclusivity lives in JS instead — see
-- quests.validateBillingFields(), which deliberately diverges from
-- contracts.validatePaymentFields' otherwise-identical shape: a quest's
-- hourly rate legitimately starts at 0 (createQuest's existing default),
-- so only flat mode requires a positive amount here.

ALTER TABLE projects ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'hourly'
  CHECK (billing_mode IN ('hourly', 'flat'));

ALTER TABLE projects ADD COLUMN flat_fee_cents INTEGER
  CHECK (flat_fee_cents IS NULL OR flat_fee_cents > 0);
