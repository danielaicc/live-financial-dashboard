# Importing bank files

Every bank lets you download your transactions. Drop those files on the
**Import** page to add them, for history older than a linked bank provides,
for banks you have not linked, or instead of linking banks at all.

## How to do it

1. On your bank's **website** (not the phone app), open the card or account
   and look for **Download** or **Export** near the transaction list. Choose
   **CSV** (sometimes "Spreadsheet" or "Excel"). If **QFX**, **OFX** or
   **Quicken** is offered, that works for every bank and is the most
   reliable. Download each card and account separately, going back as far as
   the bank allows. If your bank only offers **PDF statements**, or you want
   years it no longer offers as CSV, use those ([below](#pdf-statements)).
   The Import page has the steps for each big bank under **How do I get a file
   from my bank?**
2. In the dashboard, open **Import** and choose or drop the files; several at
   once is fine.
3. If the account is not from a linked bank, add it once. With no accounts yet,
   the form is already open on the file you dropped. You can add today's
   balance later under **Your own accounts**.
4. Each file shows what it found before anything is saved: the bank layout,
   which account it matched, how many transactions are new, and a sample
   with categories. Click **Import**.

Every import is listed at the bottom of the page and can be undone.

## Balances

For an account you added yourself, importing a file also updates its balance.
The preview shows the new balance before anything is saved, with a box to
change it. Your number always wins, and leaving the box blank keeps the
balance you have.

- **QFX/OFX files, and CSVs with a running-balance column,** state the
  balance, so that one is used, with its date. A running balance also fills
  in the daily history behind Net worth over time.
- **Other CSVs** do not. The new balance is worked out as your last balance
  plus the transactions since, and you are asked to check it.
- **A file older than your current balance** never changes it.
- For cards and loans, the balance is what you owe.

Undoing an import also puts the balance back. On the Overview, these balances
show the date they are from, and one more than a month old is flagged.
Accounts linked through Plaid keep getting their balance from the bank.

## Recognized automatically

| Bank | Files |
| --- | --- |
| Chase | Credit card CSV; checking and savings CSV |
| Bank of America | Credit card CSV; checking and savings CSV (the summary lines at the top are skipped) |
| Wells Fargo | CSV for any account (the file has no header row) |
| Capital One | Credit card CSV; 360 checking and savings CSV |
| American Express | Card activity CSV |
| Citi | Card CSV |
| Discover | Card CSV |
| Apple Card | Monthly statement CSV |
| U.S. Bank | Account CSV |
| Any bank | QFX / OFX / QBO |
| Most banks | PDF statements, checked by arithmetic ([below](#pdf-statements)) |

**Other banks' CSVs usually work too.** A file needs a date column, a
description (or payee, merchant or name) column, and either one amount
column or separate debit and credit (withdrawal and deposit) columns. Banks
differ on whether a purchase is a positive or a negative number; the importer
works it out from the layout, a Debit/Credit column, or for card accounts
from which direction most rows go. **Always check the sample in the
preview:** purchases should show as money out (negative) and payments,
refunds and deposits as money in (green). If a file comes in backwards, undo
the import and please report the bank's column names (not your data).

Banks change their download layouts from time to time. If a file is not
recognized, QFX/OFX is the fallback.

## PDF statements

Drop the PDF like any other file. Your browser turns it into text, your
dashboard finds the transactions, and no AI or outside service is involved.

PDFs are made for people, not computers, so every statement has to prove
itself: the opening balance plus every row must equal the closing balance, to
the cent.

- **It adds up:** you see the sum and the rows, and can import right away.
- **It does not add up:** importing is blocked. The rows open for you to
  compare with the statement: fix one, add one that was missed, or remove one
  that is not a transaction. The sum updates as you type. If you are sure the
  rows are right anyway, you can tick a box to say you checked them.

Good to know:

- A PDF covering several accounts shows one preview for each.
- A locked PDF asks for its password, which is used once and not saved.
- A scan or a photo has no text in it and cannot be read.
- If you already imported a CSV or QFX for the same dates, or do so later,
  transactions with the same amount within three days are not added twice.
- QFX or CSV is still the better choice where your bank offers it.

If a statement from your bank never adds up, please open an issue with the
headings and column names it uses and a few **made-up** rows. Never attach the
statement.

## Watching a folder

On the Import page, **Choose a folder** points the dashboard at the place where
you save bank files, usually Downloads. New files there show up at the top of
the page and in **Needs attention**, ready to review. Nothing is imported until
you say so.

- Only CSV, QFX, OFX, QBO and PDF files directly in that folder are read, up to
  the 100 newest (30 for PDFs), and only those that read as bank files or
  statements are shown.
- The files are never changed or deleted. **Hide** stops suggesting one.
- The folder is on the computer that runs the dashboard. In Docker, use the
  shared `bank-files` folder ([HOSTING.md](HOSTING.md#folders-in-docker)). It is
  not available on Cloudflare.

## Matching a file to an account

In order: the account number inside a QFX/OFX file or a card-number column;
4 digits in the file name that match an account's last 4; then the bank and
whether it is a card or a bank account, when only one of your accounts fits.
Otherwise you pick from the list.

## No duplicates

- Importing the same file twice, or files with overlapping dates, never adds
  a transaction twice. Two identical purchases on the same day are both kept.
- For an account linked through Plaid, rows inside the period Plaid already
  covers are skipped, and rows near where Plaid's history begins are added
  only if Plaid has no matching amount.

## Categories

Imported rows are categorized so they count the same way as synced ones:

1. Interest charges, fees, credit card payments and transfers by rule, so
   paying your card from checking is not counted as spending twice.
2. Then by how transactions with the same description were already
   categorized by Plaid, if you have linked banks.
3. Then by the bank's own category column, where the file has one.

Anything else shows as Uncategorized.

## Adding a bank

Layouts live in `CSV_FORMATS` in `src/services/imports.js`. An entry lists
the column names that identify the file (lower case, letters only), whether
it is a card file, and whether purchases are positive (`flip`). Add made-up
sample rows and an expected result to `test/banks.test.js`, and run
`npm test`. Never commit real bank files.

PDF statements have no list of banks. `src/services/statements.js` works from
where words sit on the page, and made-up statements in several banks' layouts
are in `test/sample-statements.js`. Add one there when a layout does not read.
The PDF reader itself is Mozilla's pdf.js (Apache 2.0), kept in
`public/vendor/pdfjs`; `node scripts/update-pdfjs.mjs` updates it.
