-- Accounts you add yourself (no Plaid connection), so bank files can be
-- imported for banks you have not linked, or without using Plaid at all.
-- They have connection_id NULL; the bank's name is kept on the account.
ALTER TABLE accounts ADD COLUMN manual_institution TEXT;
