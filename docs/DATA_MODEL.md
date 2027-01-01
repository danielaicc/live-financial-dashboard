# Data model

Everything is stored in one SQLite file (`data/finance-sandbox.db` or
`data/finance-production.db`). The schema lives in `src/db/migrations/`.

## Conventions

- **Money is stored in integer cents** (`amount_cents`, `current_cents`, …).
  $12.34 is stored as `1234`.
- **Transaction sign:** money **in** is positive, money **out** is negative.
  Plaid uses the opposite sign; we flip it on import.
- **Balances of liabilities** (credit cards, loans) are the amount owed, as a
  positive number. Net worth = sum of assets − sum of liabilities.
- Every account has a `kind`: `asset` or `liability`.

## Tables

| Table               | One row per                                   | Notes |
| ------------------- | --------------------------------------------- | ----- |
| `connections`       | Linked login at a provider (a Plaid "Item")   | Holds the access token, sync cursor, and status (`active`, `needs_reauth`, `error`). `environment` is `sandbox` or `production`. SimpleFIN has one row for all its banks and an empty token, because its key is in settings. |
| `feed_accounts`     | Account that SimpleFIN offers                 | What the person chose to do with it (`waiting`, `added`, `skipped`), and which way round its balance is sent. |
| `accounts`          | Account (checking, card, loan, brokerage, …)  | `connection_id` is NULL for accounts you add yourself. `type`/`subtype` use Plaid's vocabulary. |
| `balance_snapshots` | Account per day                               | Gives balance history for net-worth-over-time charts. |
| `balance_entries` | Balance typed in or taken from an imported file | For your own accounts. The newest entry for a day is that day's snapshot, so undoing an import brings the earlier one back. |
| `transactions`      | Transaction                                   | `source` is `plaid`, `simplefin`, `import` or `manual` (typed in by hand). Plaid's category (`category_primary`, `category_detailed`) and the full original record (`raw_json`) are kept. |
| `category_rules`    | "Always do this" rule                       | Matches a shop name or words in the description; sets a category, a name, or both. Lowest `position` wins. |
| `budgets`           | Monthly amount per category, from a month on  | `category` is a main or detailed category, or `ALL` for all spending. No amount means the budget ended. |
| `goals`             | Something being saved for                     | `saved_cents` is typed in, unless `follows_account` is 1: then the account's balance counts. `done_on` means finished. The cushion's choices are in `ui_settings` under `cushion`. |
| `correction_history` | Change made by hand or to a rule             | What was there before, for undo. The last 50 are kept. |
| `ai_suggestions`    | Change an AI app suggested                    | Has no effect until approved in the dashboard. `payload_json` holds the before and after and is never edited. `change_id` is the `correction_history` row once approved. |
| `ai_permissions`    | Thing AI apps may do besides reading          | Empty = AI apps can only read. Left out of portable backups. |
| `sync_runs`         | Sync attempt per connection                   | For troubleshooting. `requests` counts against SimpleFIN's daily limit. |
| `manual_entries`    | Loan or gift entered by hand                  | `entry_type` is `loan` (to be repaid) or `gift` (not repaid). `counterparty` is who paid or gave it, `category` uses Plaid's style (e.g. `EDUCATION`). Amounts are positive cents. |
| `manual_entry_repayments` | Repayment against a loan                | Outstanding on a loan = `amount_cents` − sum of its repayments (never below 0). Gifts are never outstanding. |
| `account_groups`, `account_group_members` | Your groups of accounts | Short names are `accounts.nickname`. |
| `people` | Person in the household | Names only, not logins. |
| `account_owners` | Account with a label | Whose the account is. `person_id` NULL means shared. |
| `loan_details` | Loan account | Rate and monthly payment. `bank_*` columns come from Plaid Liabilities, `own_*` columns are typed and win. The payoff math is in `services/payoff.js` (`loanSchedule`) and `services/loans.js`. |
| `holdings` | Investment an account holds now | `source` is `typed`, `file`, `simplefin` or `plaid`. `as_of_date` is the day the price is from. Cost is the total paid, or NULL when unknown. Explains the account's balance, never adds to it. |
| `security_details` | Investment whose kind or fee you set | Keyed by ticker (or name). Wins over the built-in list in `services/securities.js`. |
| `credit_card_details` | Card | APR, statement, minimum payment and due date from Plaid Liabilities. |
| `import_batches`    | Imported bank file                            | Lets an import be undone. |
| `scheduled_payments` | Payment added by hand to the Calendar   | `frequency` repeats it from `first_date`. `replaces_key` marks one that corrects a payment the app found. |
| `hidden_recurring`  | Found payment you removed                     | Keeps it out of the Calendar until you put it back. |
| `schema_migrations` | Applied migration file                        | Managed automatically. |

## Extending it

Each change to the schema is a new numbered migration file; existing data is
kept.

- **Corrections.** The bank's category and name are never overwritten. A
  person's own choice is in `category_choice` and `user_*`, what the rules say
  is in `rule_*`, and `CORRECTED_TRANSACTIONS` in
  `src/services/classification.js` picks which one counts. Anything that reads
  a category or shop name must select from it, not from `transactions`. New
  sources of transactions must call `applyRules` after saving
  (`src/services/corrections.js`).
- **Loans and gifts.** Money that never passes through an account lives in
  `manual_entries` and `manual_entry_repayments`. They are kept apart from
  `transactions` so they never mix with bank data; outstanding loans are
  reported as money owed. Always read and write them through
  `src/services/manualEntries.js`.
- **Upcoming payments.** Repeating bills and paychecks are not stored: they
  are worked out from `transactions` each time (`src/services/upcoming.js`),
  so they follow new data by themselves. Only what a person adds or removes
  is saved.
- **Your own accounts and imports.** Accounts added by hand have
  `connection_id` NULL and their bank's name in `manual_institution`
  (`src/services/accounts.js`). Imported rows are ordinary `transactions`
  with `source = 'import'`, a stable key in `provider_transaction_id`, and
  the batch they came from in `import_batch_id` (`src/services/imports.js`).
- **Investments.** Net worth reads only `balance_snapshots`; `holdings` say
  what is inside. Every source saves through `replaceHoldings` in
  `src/services/investments.js`, and a new broker layout goes in
  `src/services/holdingsFile.js`. `connections.investments_status` is NULL
  until the person turns on Plaid's paid Investments product. Purchases, sales
  and dividends are not saved.
- **Needs attention.** Alerts are not stored: `src/services/attention.js`
  works them out each time. Each has a key naming the event (this card, this
  due date). Only dismissed and snoozed keys and the chosen kinds are saved,
  in `ui_settings` under `attention`.
- **Weekly backup and watched folder.** Settings of the computer, not of the
  data: they live in `settings.json` under `folders`. Files hidden from the
  watched folder are in `ui_settings` under `watched-folder`.
- **Budgets.** Only the amounts are saved. A row in `budgets` counts from its
  month until the next row for that category, so past months keep the budget
  they had. What was spent is worked out from `transactions` each time
  (`src/services/budget.js`). Change budgets with `saveBudget`.
- **Yours, mine, ours.** `people` holds names. A row in `account_owners` labels
  an account: with a person, or with `person_id` NULL for shared. No row means
  no label. An account has one label, so the parts add up to the whole. Turn a
  person into account ids with `resolveAccountIds(db, { person })`. Labels only
  filter what is shown; they do not limit access.
- **Another aggregator.** One where a single key covers many banks needs one
  file like `src/providers/simplefin.js`; `src/services/bankFeeds.js` does the
  rest. `connections.provider` and `transactions.source` hold its id.
