# bank-gl-reconciler-cli

A zero-dependency, 100% offline Node.js CLI & ESM library (`bank-gl-reconciler`) for controllers, bookkeepers, CAS practices, and accounting teams automating **Month-End Bank-to-GL Cash Reconciliations**, **Many-to-One Stripe/Shopify Batch Payout Matching**, **Divisible-by-9 Transposition & Decimal Slide Error Diagnostics**, **Stale / Escheatment Check Aging (`>90d` / `>=180d`)**, and **Balanced ERP Adjusting Journal Entries** — with **zero bank statements, customer payment feeds, or general ledger files uploaded to any server**:

1. **3-Pass Auto-Matcher & `$0.00` GAAP Proof (`reconcile`):**
   - **Pass 1 (Exact 1-to-1):** Matches same-day signed amounts (or `±1d` exact check/reference matches) with counterparty/description token overlap tie-breaking.
   - **Pass 2 (Clearing-Lag Date Window):** Matches ACH/check clearing lags within `--window-days` (default `5` days, up to `30` days on exact check # matches) and configurable `--penny-tolerance` (default `$0.00`).
   - **Pass 3 (Many-to-One Subset-Sum Batch Payouts):** Matches a single Stripe, Shopify, or merchant payout deposit against 2–5 individual GL customer receipts summing to the exact payout amount (`--no-many-to-one` to disable).
   - **GAAP Proof Schedule:** Proves **`Adjusted Bank Balance === Adjusted Book Balance`** to **`$0.00`** (`Ending Bank + Deposits in Transit - Outstanding Checks +/- Bank Errors === Ending GL + Interest - Bank Fees - NSF Returns +/- Transposition Corrections +/- Other Book Adj`) and supports `--fail-on-variance` (exit code `2`) as a CI/close gate.
   - **Stale Check & Escheatment Aging:** Flags outstanding checks at `>=60d` (`WATCH_60`), `>90d` (`STALE_90`), and `>=180d` (`ESCHEAT_180` unclaimed-property risk).
2. **Balanced ERP Adjusting Journal Entries (`je`):** Automatically generates balanced (`DR === CR` to `$0.00`) adjusting journal entries for bank wire/service fees, NSF returned checks, interest credits, unrecorded cash items, and transposition corrections in **QuickBooks Online (`--erp qbo`)**, **Xero (`--erp xero`)**, or **Oracle NetSuite (`--erp netsuite`)** CSV formats (plus `markdown` and `json`).
3. **Divisible-by-9 Transposition & Slide Error Scanner (`transposition`):** Dedicated diagnostic scanner across unmatched Bank vs. GL lines that pinpoints classic adjacent digit transpositions (e.g., `-$2,450.00` bank vs. `-$2,540.00` GL → `$90.00` variance, digits `'45' ↔ '54'`) and `10x`/`100x` decimal slide errors where `|Bank - GL|` in cents is divisible by 9.

> **Prefer an interactive browser-local Bank-to-GL reconciliation workbench with drag-and-drop Chase/Mercury/QBO/Xero/NetSuite CSV import, manual 1-to-N matching, live GAAP proof schedule, 6-sheet CPA Excel (`.xlsx`) audit workpaper export, and sign-off PDF pack (zero bank or GL data leaves your browser)?** Use **[BankRecSheet (`https://bankrec.hanzilla.co`)](https://bankrec.hanzilla.co)**.

## Quick Usage

Requires Node.js `>= 18.0.0` (zero runtime dependencies — no `npm install` needed).

```bash
# 1. Run full 3-pass Bank-to-GL reconciliation, stale check aging & $0.00 GAAP proof
node bin/cli.mjs reconcile samples/bank.csv samples/gl.csv
node bin/cli.mjs reconcile samples/bank.csv samples/gl.csv --window-days 5 --penny-tolerance 0.00 --fail-on-variance
node bin/cli.mjs reconcile samples/bank.csv samples/gl.csv --format json -o out/reconciliation.json
node bin/cli.mjs reconcile samples/bank.csv samples/gl.csv --format csv -o out/reconciliation.csv

# 2. Generate balanced adjusting journal entries (DR === CR to $0.00) for QBO, Xero, or NetSuite
node bin/cli.mjs je samples/bank.csv samples/gl.csv --erp qbo
node bin/cli.mjs je samples/bank.csv samples/gl.csv --erp xero --entity "Meridian Precision Logistics Inc." -o out/xero_aje.csv
node bin/cli.mjs je samples/bank.csv samples/gl.csv --erp netsuite -o out/netsuite_aje.csv
node bin/cli.mjs je samples/bank.csv samples/gl.csv --erp qbo --format markdown

# 3. Run dedicated divisible-by-9 transposition & decimal slide-error diagnostic scan
node bin/cli.mjs transposition samples/bank.csv samples/gl.csv
node bin/cli.mjs transposition samples/bank.csv samples/gl.csv --format json --fail-on-findings
node bin/cli.mjs transposition samples/bank.csv samples/gl.csv --format csv -o out/transpositions.csv
```

### Verified Terminal Output (`reconcile`, `transposition`, & `je`)

Running `node bin/cli.mjs reconcile samples/bank.csv samples/gl.csv --fail-on-variance` on the included Nov 30, 2026 synthetic month-end close (`samples/bank.csv` & `samples/gl.csv`):

```markdown
# Bank-to-GL Cash Reconciliation & GAAP Proof Report

- **Entity:** Meridian Precision Logistics Inc. | **Close Date:** `2026-11-30` | **Cash Account:** `1010 Cash - Operating`
- **Proof Status:** **RECONCILED ($0.00 EXACT TIE-OUT)** | **Reconciled Variance:** **$0.00**
- **3-Pass Auto-Matcher:** **82.86%** matched (28/34 Bank lines, 30/36 GL lines) — Pass 1 Exact: **20** | Pass 2 Clearing-Lag Window (`±5d`): **7** | Pass 3 Many-to-One Batch: **1**
- **Diagnostics:** Divisible-by-9 Transposition/Slide Findings: **1** | Stale Checks (>90d): **1** ($1,680.00) | Escheatment Risk (>=180d): **0** | Adjusting JEs: **4** ($1,789.80 DR = CR)

## GAAP Bank-to-Book Proof Schedule

| Bank Side | Amount | Book Side (GL) | Amount |
| --- | ---: | --- | ---: |
| Ending Bank Statement Balance | $248,400.00 | Ending Unadjusted GL Balance | $255,915.40 |
| (+) Deposits in Transit (2) | +$12,630.20 | (+) Interest Credits | +$214.80 |
| (-) Outstanding Checks (3) | -$6,295.00 | (-) Bank Service / Wire Fees | -$35.00 |
| (+/-) Bank Errors | $0.00 | (-) NSF / Returned Checks | -$1,450.00 |
| | | (+/-) Transposition Corrections | +$90.00 |
| | | (+/-) Other Book Adjustments | $0.00 |
| **Adjusted Bank Balance** | **$254,735.20** | **Adjusted Book Balance** | **$254,735.20** |
| **Reconciled Variance** | **$0.00** | **Status** | **PASS ($0.00)** |

## Pass 3 Many-to-One Batch Payout Matches

| Group | Bank Date | Bank Description | Bank Amount | GL Receipts Matched | Variance |
| --- | --- | --- | ---: | --- | ---: |
| `M-028` | 2026-11-18 | STRIPE TRANSFER PAYOUT BATCH #ST-9942 (3 Invoices Settled) | $14,820.00 | STR-INV-9104 ($6,180.00) + STR-INV-9108 ($3,400.00) + STR-INV-9101 ($5,240.00) | $0.00 |

## Divisible-by-9 Transposition & Slide Diagnostics

| ID | Type | Ref / Check | Bank Cleared | GL Booked | Book Adj | Pattern |
| --- | --- | --- | ---: | ---: | ---: | --- |
| `TRN-01` | `TRANSPOSITION` | Check #1174 | -$2,450.00 | -$2,540.00 | +$90.00 | Digits '45' ↔ '54' transposed |

## Outstanding Checks & Stale / Escheatment Aging

| Issue Date | Check / Ref | Payee / Description | Days O/S | Aging Flag | Amount |
| --- | --- | --- | ---: | --- | ---: |
| 2026-08-12 | `#1014` | Check #1014 — Harbor Freight & Logistics (Uncashed 110 Days) | 110d | `STALE_90` | $1,680.00 |
| 2026-11-26 | `#1188` | Check #1188 — Summit Packaging Supply Co | 4d | `CURRENT` | $3,420.00 |
| 2026-11-29 | `#1191` | Check #1191 — Pacific Utility Services | 1d | `CURRENT` | $1,195.00 |
```

Running `node bin/cli.mjs transposition samples/bank.csv samples/gl.csv`:

```markdown
# Divisible-by-9 Transposition & Slide Error Scan

- **Unmatched Pool Scanned:** 6 Bank lines × 6 GL lines | **Candidates Found:** **1**

| ID | Type | Ref / Check | Bank Date | Bank Amount | GL Date | GL Amount | Variance | Book Adj | Pattern |
| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- |
| `TRN-01` | `TRANSPOSITION` | Check #1174 | 2026-11-20 | -$2,450.00 | 2026-11-18 | -$2,540.00 | $90.00 | +$90.00 | Digits '45' ↔ '54' transposed |

- **TRN-01:** Check #1174 cleared bank at -$2,450.00 vs. GL booked -$2,540.00 ($90.00 variance, divisible by 9). Digits '45' ↔ '54' transposed.
```

Running `node bin/cli.mjs je samples/bank.csv samples/gl.csv --erp qbo`:

```csv
JournalNo,JournalDate,AccountName,Debits,Credits,Description,Name
AJE-01,2026-11-30,6420 Bank Service & Wire Fees,35.00,,CHASE OUTGOING DOMESTIC WIRE TRANSFER FEE,Bank Adjustment
AJE-01,2026-11-30,1010 Cash - Operating,,35.00,CHASE OUTGOING DOMESTIC WIRE TRANSFER FEE,Bank Adjustment
AJE-02,2026-11-30,1200 Accounts Receivable,1450.00,,NSF RETURNED CHECK #8821 — CRESTVIEW DISTRIBUTORS,CRESTVIEW DISTRIBUTORS
AJE-02,2026-11-30,1010 Cash - Operating,,1450.00,NSF RETURNED CHECK #8821 — CRESTVIEW DISTRIBUTORS,CRESTVIEW DISTRIBUTORS
AJE-03,2026-11-30,1010 Cash - Operating,214.80,,CHASE COMMERCIAL SWEEP INTEREST CREDIT NOV 2026,Bank Adjustment
AJE-03,2026-11-30,4910 Interest Income,,214.80,CHASE COMMERCIAL SWEEP INTEREST CREDIT NOV 2026,Bank Adjustment
AJE-04,2026-11-30,1010 Cash - Operating,90.00,,"Correct transposition error on Check #1174 (Bank -$2,450.00 vs GL -$2,540.00)",Northstar Legal Counsel LLP
AJE-04,2026-11-30,6510 Professional & Legal Fees,,90.00,"Correct transposition error on Check #1174 (Bank -$2,450.00 vs GL -$2,540.00)",Northstar Legal Counsel LLP
```

## Programmatic Library API

```js
import fs from 'node:fs';
import {
  buildAdjustingJeCsv,
  parseBankCsv,
  parseGlCsv,
  runBankReconciliation,
  scanTranspositions,
} from './src/index.mjs';

const bank = parseBankCsv(fs.readFileSync('samples/bank.csv', 'utf8'));
const gl = parseGlCsv(fs.readFileSync('samples/gl.csv', 'utf8'));

// 1. Run 3-pass reconciliation + GAAP proof + stale check aging + adjusting JEs
const result = runBankReconciliation(bank.lines, gl.lines, {
  statementEndDate: '2026-11-30',
  endingBankBalance: bank.detectedEndingBalance,
  endingGlBalance: gl.detectedEndingBalance,
  dateWindowDays: 5,
  pennyTolerance: 0.0,
  enableManyToOne: true,
  staleCheckDays: 90,
});

console.log(
  result.proof.adjustedBankBalance, // 254735.2
  result.proof.adjustedBookBalance, // 254735.2
  result.proof.reconciledVariance,  // 0
  result.stats.matchRatePct,        // 82.86
);

// 2. Generate balanced ERP Adjusting JE CSV ('qbo' | 'xero' | 'netsuite')
const qboCsv = buildAdjustingJeCsv(result, 'qbo', 'Meridian Precision Logistics Inc.');

// 3. Run standalone divisible-by-9 transposition & decimal slide scan on unmatched pools
const scan = scanTranspositions(
  result.unmatchedBank.map((b) => b.line),
  result.unmatchedGl.map((g) => g.line),
  { dateWindowDays: 5 },
);
console.log(scan.transpositions[0]?.likelyTransposedDigits); // Digits '45' ↔ '54' transposed
```

## Important Non-CPA-Attestation Disclaimer

`bank-gl-reconciler-cli` is an **offline cash-reconciliation preparation, diagnostic, and ERP close-automation utility** — it is **not** a CPA firm, formal GAAP/SOX audit attestation, legal/escheatment compliance opinion, or substitute for independent external auditor review.

- Period-end cash reconciliations, bank-error dispute claims, stale-check void/reissue policies, state unclaimed-property (escheatment) filings, and general ledger adjusting journal entries require documented preparer/controller review and approval by a qualified accounting professional.
- Always verify generated proof schedules and adjusting journal entries against official bank statements, cut-off statements, and your ERP trial balance before posting to production books.
- All records in `samples/bank.csv` and `samples/gl.csv` are 100% synthetic fictional test data.

## Running Tests

```bash
npm test
# or
node --test
```

## License

MIT — see [LICENSE](LICENSE).
