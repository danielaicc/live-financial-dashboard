// Made-up statements in the shapes real banks print them. Names, numbers and
// shops are invented; only the layouts follow the banks' own.
import { makePdf } from './make-pdf.js';

/** Lays out lines top to bottom. A line is a list of cells, or a number for a gap. */
function page(lines, { top = 40, step = 13 } = {}) {
  let y = top;
  const out = [];
  for (const line of lines) {
    if (typeof line === 'number') {
      y += line;
      continue;
    }
    for (const [x, text, opts] of line) out.push([x, y, text, opts]);
    y += step;
  }
  return out;
}
const R = { right: true };
const BIG = { size: 12 };

/** Sections give the direction; no minus signs, no years; checks and daily balances in side tables. */
export const chaseChecking = () => makePdf([
  page([
    [[40, 'CHASE'], [360, 'December 12, 2025 through January 13, 2026']],
    [[360, 'Account Number: 000000123454321']],
    [[360, 'Web site: Chase.com']],
    20,
    [[40, 'CHECKING SUMMARY', BIG], [200, 'Chase Total Checking']],
    [[300, 'AMOUNT', R]],
    [[40, 'Beginning Balance'], [300, '$2,400.10', R]],
    [[40, 'Deposits and Additions'], [300, '3,150.00', R]],
    [[40, 'Checks Paid'], [300, '-1,275.00', R]],
    [[40, 'ATM & Debit Card Withdrawals'], [300, '-186.43', R]],
    [[40, 'Electronic Withdrawals'], [300, '-820.55', R]],
    [[40, 'Fees'], [300, '-12.00', R]],
    [[40, 'Ending Balance'], [300, '$3,256.12', R]],
    20,
    [[40, '*start*deposits and additions', { size: 1 }]],
    [[40, 'DEPOSITS AND ADDITIONS', BIG]],
    [[40, 'DATE'], [90, 'DESCRIPTION'], [560, 'AMOUNT', R]],
    [[40, '12/15'], [90, 'Northwind Foods Payroll PPD ID: 9111111111'], [560, '$3,000.00', R]],
    [[40, '01/05'], [90, 'Zelle Payment From Robin Example 1234567'], [560, '150.00', R]],
    [[40, 'Total Deposits and Additions'], [560, '$3,150.00', R]],
    20,
    [[40, 'CHECKS PAID', BIG]],
    [[40, 'CHECK NO.'], [120, 'DESCRIPTION'], [300, 'DATE'], [400, 'AMOUNT', R]],
    [[40, '1041 ^'], [300, '12/18'], [400, '$1,200.00', R]],
    [[40, '1043 * ^'], [300, '01/02'], [400, '75.00', R]],
    [[40, 'Total Checks Paid'], [400, '$1,275.00', R]],
  ]),
  page([
    [[40, 'ATM & DEBIT CARD WITHDRAWALS', BIG]],
    [[40, 'DATE'], [90, 'DESCRIPTION'], [560, 'AMOUNT', R]],
    [[40, '12/20'], [90, 'Card Purchase 12/19 Corner Bakery Springfield IL Card 9876'], [560, '$26.43', R]],
    [[40, '12/31'], [90, 'ATM Withdrawal 12/31 100 Main St Springfield IL Card 9876'], [560, '160.00', R]],
    [[40, 'Total ATM & Debit Card Withdrawals'], [560, '$186.43', R]],
    20,
    [[40, 'ELECTRONIC WITHDRAWALS', BIG]],
    [[40, 'DATE'], [90, 'DESCRIPTION'], [560, 'AMOUNT', R]],
    [[40, '12/22'], [90, 'Prairie Power & Light Utility PPD ID: 2222222222'], [560, '$120.55', R]],
    [[40, '01/08'], [90, 'Orig CO Name:Blue Heron Lending Orig ID:3333333333 Desc Date:010826'], [560, '700.00', R]],
    [[90, 'CO Entry Descr:Loan Pmt Sec:PPD']],
    [[40, 'Total Electronic Withdrawals'], [560, '$820.55', R]],
    20,
    [[40, 'FEES', BIG]],
    [[40, 'DATE'], [90, 'DESCRIPTION'], [560, 'AMOUNT', R]],
    [[40, '01/13'], [90, 'Monthly Service Fee'], [560, '$12.00', R]],
    20,
    [[40, 'DAILY ENDING BALANCE', BIG]],
    [[40, 'DATE'], [160, 'AMOUNT', R], [240, 'DATE'], [360, 'AMOUNT', R]],
    [[40, '12/15'], [160, '$5,400.10', R], [240, '12/31'], [360, '3,893.12', R]],
    [[40, '12/18'], [160, '4,200.10', R], [240, '01/13'], [360, '3,256.12', R]],
  ]),
]);

/** A card with purchases as plain numbers and payments with a minus, balances side by side with a payment box. */
export const chaseCard = () => makePdf([
  page([
    [[40, 'Manage your account online: www.chase.com/cardhelp']],
    [[300, 'New Balance'], [420, 'Payment Due Date']],
    [[300, '$418.37'], [420, '02/09/26']],
    [[300, 'Minimum Payment Due']],
    [[300, '$35.00']],
    20,
    [[40, 'ACCOUNT SUMMARY', BIG]],
    [[40, 'Account Number: XXXX XXXX XXXX 7788']],
    [[40, 'Previous Balance'], [300, '$512.20', R]],
    [[40, 'Payment, Credits'], [300, '-$532.20', R]],
    [[40, 'Purchases'], [300, '+$427.06', R]],
    [[40, 'Interest Charged'], [300, '+$11.31', R]],
    [[40, 'New Balance'], [300, '$418.37', R]],
    [[40, 'Opening/Closing Date'], [300, '12/16/25 - 01/15/26', R]],
    [[40, 'Credit Limit'], [300, '$9,000', R]],
  ]),
  page([
    [[40, 'ACCOUNT ACTIVITY', BIG]],
    [[40, 'Date of']],
    [[40, 'Transaction'], [150, 'Merchant Name or Transaction Description'], [560, '$ Amount', R]],
    [[40, 'PAYMENTS AND OTHER CREDITS']],
    [[40, '01/03'], [150, 'Payment Thank You-Mobile'], [560, '-512.20', R]],
    [[40, '01/09'], [150, 'LANTERN BOOKS REFUND 555-0100 IL'], [560, '-20.00', R]],
    [[40, 'PURCHASE']],
    [[40, '12/17'], [150, 'GREENGROCER CO-OP SPRINGFIELD IL'], [560, '84.06', R]],
    [[40, '12/29'], [150, 'SKYLARK AIRWAYS 0011223344 IL'], [560, '318.00', R]],
    [[150, '022026 1 Q SPI DEN']],
    [[40, '01/11'], [150, 'PAPER & PINE STATIONERY'], [560, '25.00', R]],
    [[40, 'INTEREST CHARGED']],
    [[40, '01/15'], [150, 'PURCHASE INTEREST CHARGE'], [560, '11.31', R]],
    [[200, 'TOTAL INTEREST FOR THIS PERIOD'], [560, '$11.31', R]],
    20,
    [[200, '2026 Totals Year-to-Date']],
    [[200, 'Total fees charged in 2026'], [560, '$0.00', R]],
    [[200, 'Total interest charged in 2026'], [560, '$11.31', R]],
    20,
    [[40, 'INTEREST CHARGES', BIG]],
    [[40, 'Purchases'], [300, '24.99%(v)(d)'], [400, '$533.10'], [560, '$11.31', R]],
  ]),
]);

/** Minus signs, two-digit years, and checks printed two to a line. */
export const bofaChecking = () => makePdf([
  page([
    [[40, 'Your Adv Plus Banking', BIG]],
    [[40, 'for November 1, 2025 to November 30, 2025'], [380, 'Account number: 0012 3456 7890']],
    [[40, 'bankofamerica.com']],
    20,
    [[40, 'Account summary', BIG]],
    [[40, 'Beginning balance on November 1, 2025'], [360, '$1,000.00', R]],
    [[40, 'Deposits and other additions'], [360, '2,210.15', R]],
    [[40, 'Withdrawals and other subtractions'], [360, '-345.60', R]],
    [[40, 'Checks'], [360, '-260.00', R]],
    [[40, 'Service fees'], [360, '-0.00', R]],
    [[40, 'Ending balance on November 30, 2025'], [360, '$2,604.55', R]],
    20,
    [[40, 'Deposits and other additions', BIG]],
    [[40, 'Date'], [90, 'Description'], [560, 'Amount', R]],
    [[40, '11/14/25'], [90, 'NORTHWIND FOODS DES:PAYROLL ID:XXXXX4455 INDN:EXAMPLE ROBIN'], [560, '2,210.00', R]],
    [[40, '11/28/25'], [90, 'Interest Earned'], [560, '0.15', R]],
    [[40, 'Total deposits and other additions'], [560, '$2,210.15', R]],
    20,
    [[40, 'Withdrawals and other subtractions', BIG]],
    [[40, 'Date'], [90, 'Description'], [560, 'Amount', R]],
    [[40, '11/03/25'], [90, 'CHECKCARD 1102 CORNER BAKERY SPRINGFIELD IL'], [560, '-45.60', R]],
    [[40, '11/20/25'], [90, 'CAPITAL ONE DES:MOBILE PMT ID:XXXXX'], [560, '-300.00', R]],
    [[40, 'Total withdrawals and other subtractions'], [560, '-$345.60', R]],
    20,
    [[40, 'Checks', BIG]],
    [[40, 'Date'], [100, 'Check #'], [250, 'Amount', R], [320, 'Date'], [380, 'Check #'], [560, 'Amount', R]],
    [[40, '11/05/25'], [100, '1201'], [250, '-60.00', R], [320, '11/19/25'], [380, '1203*'], [560, '-200.00', R]],
    [[320, 'Total checks'], [560, '-$260.00', R]],
  ]),
]);

/** Reference and account numbers in their own columns before the amount. */
export const bofaCard = () => makePdf([
  page([
    [[40, 'www.bankofamerica.com'], [360, 'Account# 4400 6612 3456 2468']],
    [[360, 'December 22 - January 21, 2026']],
    [[40, 'Previous Balance'], [280, '$89.00', R]],
    [[40, 'Payments and Other Credits'], [280, '-$89.00', R]],
    [[40, 'Purchases and Adjustments'], [280, '$61.75', R]],
    [[40, 'New Balance Total'], [280, '$61.75', R]],
    [[40, 'Total Minimum Payment Due'], [280, '$25.00', R]],
    [[40, 'Total Credit Line'], [280, '$5,000.00', R]],
    20,
    [[40, 'Transactions', BIG]],
    [[40, 'Transaction'], [100, 'Posting'], [380, 'Reference'], [440, 'Account']],
    [[40, 'Date'], [100, 'Date'], [150, 'Description'], [380, 'Number'], [440, 'Number'], [540, 'Amount', R], [570, 'Total', R]],
    [[150, 'Payments and Other Credits']],
    [[40, '01/10'], [100, '01/11'], [150, 'PAYMENT - THANK YOU'], [380, '5544'], [440, '2468'], [540, '-89.00', R]],
    [[150, 'TOTAL PAYMENTS AND OTHER CREDITS FOR THIS PERIOD'], [570, '-$89.00', R]],
    [[150, 'Purchases and Adjustments']],
    [[40, '12/23'], [100, '12/24'], [150, 'CORNER BAKERY SPRINGFIELD IL'], [380, '9911'], [440, '2468'], [540, '41.75', R]],
    [[40, '01/15'], [100, '01/16'], [150, 'RIVERSIDE PARKING 555-0101 IL'], [380, '9912'], [440, '2468'], [540, '20.00', R]],
    [[150, 'TOTAL PURCHASES AND ADJUSTMENTS FOR THIS PERIOD'], [570, '$61.75', R]],
  ]),
]);

/** Separate money-in and money-out columns, and a balance only on the day's last row. */
export const wellsFargo = () => makePdf([
  page([
    [[40, 'Wells Fargo Everyday Checking', BIG]],
    [[40, 'March 31, 2026'], [500, 'Page 1 of 2']],
    [[40, 'Statement period activity summary', BIG], [360, 'Account number: 1234567893']],
    [[40, 'Beginning balance on 3/1'], [280, '$640.00', R]],
    [[40, 'Deposits/Additions'], [280, '1,500.00', R]],
    [[40, 'Withdrawals/Subtractions'], [280, '- 1,031.20', R]],
    [[40, 'Ending balance on 3/31'], [280, '$1,108.80', R]],
    [[40, 'wellsfargo.com']],
    20,
    [[40, 'Transaction history', BIG]],
    [[90, 'Check'], [430, 'Deposits/', R], [500, 'Withdrawals/', R], [570, 'Ending daily', R]],
    [[40, 'Date'], [90, 'Number'], [140, 'Description'], [430, 'Additions', R], [500, 'Subtractions', R], [570, 'balance', R]],
    [[40, '3/3'], [140, 'Purchase authorized on 03/02 Greengrocer CO-OP'], [500, '58.20', R]],
    [[140, 'Springfield IL S123456789 Card 9876']],
    [[40, '3/3'], [140, 'Recurring Payment authorized on 03/01 Streamly'], [500, '15.00', R], [570, '566.80', R]],
    [[40, '3/13'], [140, 'Northwind Foods Payroll 260313 Robin Example'], [430, '1,500.00', R], [570, '2,066.80', R]],
    [[40, '3/20'], [90, '204'], [140, 'Check'], [500, '900.00', R]],
    [[40, '3/20'], [140, 'Zelle to Sam Example on 03/20 Ref #Rp0Abc'], [500, '58.00', R], [570, '1,108.80', R]],
    [[40, 'Ending balance on 3/31'], [570, '1,108.80', R]],
    [[40, 'Totals'], [430, '$1,500.00', R], [500, '$1,031.20', R]],
  ]),
]);

/** Month names, a spaced-out minus sign, and interest shown only as a total without a date. */
export const capitalOneCard = () => makePdf([
  page([
    [[40, 'Dec 10, 2025 - Jan 9, 2026  |  31 days in Billing Cycle']],
    [[40, 'Travel Card ending in 4455'], [360, 'capitalone.com']],
    [[40, 'Payment Information', BIG], [330, 'Account Summary', BIG]],
    [[40, 'Payment Due Date'], [330, 'Previous Balance'], [570, '$300.00', R]],
    [[40, 'Feb 3, 2026'], [330, 'Payments'], [570, '- $200.00', R]],
    [[40, 'New Balance'], [180, 'Minimum Payment Due'], [330, 'Other Credits'], [570, '$0.00', R]],
    [[40, '$165.49'], [180, '$25.00'], [330, 'Transactions'], [570, '+ $61.20', R]],
    [[330, 'Fees Charged'], [570, '+ $0.00', R]],
    [[330, 'Interest Charged'], [570, '+ $4.29', R]],
    [[330, 'New Balance'], [570, '= $165.49', R]],
    [[330, 'Credit Limit'], [570, '$4,000.00', R]],
  ]),
  page([
    [[40, 'Transactions', BIG]],
    [[40, 'ROBIN EXAMPLE #4455: Payments, Credits and Adjustments']],
    [[40, 'Trans Date'], [110, 'Post Date'], [180, 'Description'], [570, 'Amount', R]],
    [[40, 'Dec 30'], [110, 'Dec 31'], [180, 'CAPITAL ONE MOBILE PYMT'], [570, '- $200.00', R]],
    [[40, 'ROBIN EXAMPLE #4455: Transactions']],
    [[40, 'Trans Date'], [110, 'Post Date'], [180, 'Description'], [570, 'Amount', R]],
    [[40, 'Dec 12'], [110, 'Dec 13'], [180, 'TRATTORIA SOLE ROMA'], [570, '$41.20', R]],
    [[180, 'EUR 35.00']],
    [[40, 'Jan 2'], [110, 'Jan 3'], [180, 'RIVERSIDE PARKING'], [570, '$20.00', R]],
    [[40, 'Interest Charged']],
    [[40, 'Interest Charge on Purchases'], [570, '$4.29', R]],
    [[40, 'Interest Charge on Cash Advances'], [570, '$0.00', R]],
  ]),
]);

/** British: day before month, the date only on each day's first row, balances carried between pages. */
export const ukCurrent = () => makePdf([
  page([
    [[40, 'Millbrook Building Society', BIG], [400, 'Sort code 01-02-03']],
    [[40, 'Statement period 1 November 2025 to 30 November 2025'], [400, 'Account number 12348765']],
    20,
    [[40, 'Date'], [110, 'Details'], [380, 'Paid out', R], [460, 'Paid in', R], [550, 'Balance', R]],
    [[40, '01 Nov 25'], [110, 'Balance brought forward'], [550, '£200.00', R]],
    [[40, '03 Nov 25'], [110, 'DD RIVER WATER PLC'], [380, '30.00', R]],
    [[110, 'CARD CORNER SHOP'], [380, '4.50', R], [550, '165.50', R]],
    [[40, '05 Nov 25'], [110, 'FP FROM S EXAMPLE'], [460, '100.00', R], [550, '265.50', R]],
    [[110, 'Balance carried forward'], [550, '265.50', R]],
  ]),
  page([
    [[40, 'Date'], [110, 'Details'], [380, 'Paid out', R], [460, 'Paid in', R], [550, 'Balance', R]],
    [[110, 'Balance brought forward'], [550, '265.50', R]],
    [[40, '28 Nov 25'], [110, 'NORTHWIND FOODS SALARY'], [460, '1,800.00', R]],
    [[110, 'SO RENT'], [380, '900.00', R], [550, '1,165.50', R]],
    [[110, 'Closing balance'], [550, '£1,165.50', R]],
  ]),
]);

/** Two accounts in one PDF, with one signed amount column and a running balance. */
export const creditUnion = () => makePdf([
  page([
    [[40, 'Prairie Community Credit Union', BIG], [400, 'Statement Period 10/01/2025 - 10/31/2025']],
    20,
    [[40, 'REGULAR SAVINGS', BIG], [300, 'Account Number: 5550001']],
    [[40, 'Date'], [110, 'Transaction Description'], [420, 'Amount', R], [520, 'Balance', R]],
    [[40, '10/01'], [110, 'Previous Balance'], [520, '1,500.00', R]],
    [[40, '10/15'], [110, 'Transfer From Share 0002'], [420, '250.00', R], [520, '1,750.00', R]],
    [[40, '10/31'], [110, 'Dividend 0.10%'], [420, '0.14', R], [520, '1,750.14', R]],
    [[40, '10/31'], [110, 'Ending Balance'], [520, '1,750.14', R]],
    20,
    [[40, 'FREE CHECKING', BIG], [300, 'Account Number: 5550002']],
    [[40, 'Date'], [110, 'Transaction Description'], [420, 'Amount', R], [520, 'Balance', R]],
    [[40, '10/01'], [110, 'Previous Balance'], [520, '820.00', R]],
    [[40, '10/15'], [110, 'Transfer To Share 0001'], [420, '250.00-', R], [520, '570.00', R]],
    [[40, '10/17'], [110, 'POS GREENGROCER CO-OP SPRINGFIELD'], [420, '71.35-', R], [520, '498.65', R]],
    [[40, '10/31'], [110, 'Ending Balance'], [520, '498.65', R]],
  ]),
]);

/** The printed rows are $40 short of the closing balance, as when a row is an image. */
export const missingRow = () => makePdf([
  page([
    [[40, 'Lakeside Bank', BIG]],
    [[40, 'Statement period 05/01/2026 - 05/31/2026'], [360, 'Account ending in 3131']],
    [[40, 'Beginning balance'], [300, '$500.00', R]],
    [[40, 'Ending balance'], [300, '$410.00', R]],
    20,
    [[40, 'Withdrawals', BIG]],
    [[40, 'Date'], [110, 'Description'], [420, 'Amount', R]],
    [[40, '05/04'], [110, 'CORNER BAKERY'], [420, '20.00', R]],
    [[40, '05/12'], [110, 'RIVERSIDE PARKING'], [420, '30.00', R]],
  ]),
]);

/** A PDF with a picture of a statement in it: no text at all. */
export const scanned = () => makePdf([[]]);

/** Not a statement, though it has a date, an amount and the word balance. */
export const invoice = () => makePdf([
  page([
    [[40, 'Invoice from Maple Plumbing', BIG]],
    [[40, 'Account 9917'], [300, 'Date'], [360, '04/02/2026']],
    [[40, '04/02/2026'], [110, 'Replace kitchen tap'], [420, '$180.00', R]],
    [[40, 'Balance due'], [420, '$180.00', R]],
  ]),
]);
