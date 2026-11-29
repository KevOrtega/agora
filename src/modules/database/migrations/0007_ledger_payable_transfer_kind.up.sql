-- New ledger transaction kind for moving amounts from a customer balance to a business payable
-- (CreditLedger.moveToBusinessPayable), previously recorded as 'order_debit'. Existing rows keep
-- their kind; the ledger is immutable.
ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_kind_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_kind_check CHECK (kind IN (
  'topup', 'order_debit', 'refund', 'commission', 'payout', 'adjustment', 'payable_transfer'
));
