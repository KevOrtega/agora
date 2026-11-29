-- Fails (check violation) if 'payable_transfer' transactions exist: the ledger is immutable, so
-- such rows are never rewritten or deleted.
ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_kind_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_kind_check CHECK (kind IN (
  'topup', 'order_debit', 'refund', 'commission', 'payout', 'adjustment'
));
