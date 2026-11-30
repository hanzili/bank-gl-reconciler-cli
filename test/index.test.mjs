import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  autoClassifyBankLine,
  buildAdjustingJeCsv,
  buildAdjustingJeJson,
  detectTransposedDigits,
  formatReconcileCsv,
  formatReconcileMarkdown,
  parseBankCsv,
  parseCsvRows,
  parseGlCsv,
  round2,
  runBankReconciliation,
  scanTranspositions,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT, 'bin', 'cli.mjs');
const SAMPLE_BANK_PATH = path.join(ROOT, 'samples', 'bank.csv');
const SAMPLE_GL_PATH = path.join(ROOT, 'samples', 'gl.csv');

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('1. CSV parser handles RFC-4180 quotes, BOM, US dates, parenthesized negatives, and Debit/Credit columns', () => {
  const bankCsv = [
    '\uFEFFPosting Date,Description,Reference,Amount,Running Balance',
    '11/05/2026,"Vendor, Inc. ""Check #4412"" Payment",CHK-4412,"($1,250.50)","$10,000.00"',
    '2026-11-06,ACH Deposit — Customer Receipt,ACH-901,$2500.50,$12500.50',
  ].join('\n');

  const parsedBank = parseBankCsv(bankCsv);
  assert.equal(parsedBank.lines.length, 2);
  assert.equal(parsedBank.lines[0].date, '2026-11-05');
  assert.equal(parsedBank.lines[0].description, 'Vendor, Inc. "Check #4412" Payment');
  assert.equal(parsedBank.lines[0].checkNumber, '4412');
  assert.equal(parsedBank.lines[0].amount, -1250.5);
  assert.equal(parsedBank.detectedEndingBalance, 12500.5);
  assert.equal(parsedBank.detectedEndDate, '2026-11-06');

  const glCsv = [
    'Trans Date,Account,Counterparty,Memo,Ref,Debit,Credit,Running Balance',
    '11/05/2026,1010 Cash,Vendor Inc,Check #4412,CHK-4412,,1250.50,10000.00',
    '11/06/2026,1010 Cash,Customer A,Receipt,CR-1,2500.50,,12500.50',
  ].join('\n');

  const parsedGl = parseGlCsv(glCsv);
  assert.equal(parsedGl.lines.length, 2);
  assert.equal(parsedGl.lines[0].amount, -1250.5);
  assert.equal(parsedGl.lines[1].amount, 2500.5);
  assert.equal(parsedGl.detectedEndingBalance, 12500.5);
});

test('2. Sample Nov 30, 2026 close matches BankRecSheet exact math parity ($0.00 GAAP proof)', () => {
  const bankParsed = parseBankCsv(fs.readFileSync(SAMPLE_BANK_PATH, 'utf8'));
  const glParsed = parseGlCsv(fs.readFileSync(SAMPLE_GL_PATH, 'utf8'));

  assert.equal(bankParsed.lines.length, 34);
  assert.equal(glParsed.lines.length, 36);
  assert.equal(bankParsed.detectedEndingBalance, 248400.0);
  assert.equal(glParsed.detectedEndingBalance, 255915.4);
  assert.equal(bankParsed.detectedEndDate, '2026-11-30');

  const res = runBankReconciliation(bankParsed.lines, glParsed.lines, {
    statementEndDate: '2026-11-30',
    endingBankBalance: bankParsed.detectedEndingBalance,
    endingGlBalance: glParsed.detectedEndingBalance,
    dateWindowDays: 5,
    pennyTolerance: 0.0,
    enableManyToOne: true,
    staleCheckDays: 90,
  });

  // 3-pass match counts
  assert.equal(res.stats.pass1Count, 20);
  assert.equal(res.stats.pass2Count, 7);
  assert.equal(res.stats.pass3Count, 1);
  assert.equal(res.stats.matchedBankCount, 28);
  assert.equal(res.stats.matchedGlCount, 30);
  assert.equal(res.stats.matchRatePct, 82.86);

  // Proof schedule exact tie-out
  assert.equal(res.proof.endingBankBalance, 248400.0);
  assert.equal(res.proof.depositsInTransitCount, 2);
  assert.equal(res.proof.depositsInTransitTotal, 12630.2);
  assert.equal(res.proof.outstandingChecksCount, 3);
  assert.equal(res.proof.outstandingChecksTotal, 6295.0);
  assert.equal(res.proof.adjustedBankBalance, 254735.2);

  assert.equal(res.proof.endingGlBalance, 255915.4);
  assert.equal(res.proof.interestCreditsTotal, 214.8);
  assert.equal(res.proof.bankFeesTotal, 35.0);
  assert.equal(res.proof.nsfReturnsTotal, 1450.0);
  assert.equal(res.proof.transpositionCorrectionTotal, 90.0);
  assert.equal(res.proof.adjustedBookBalance, 254735.2);
  assert.equal(res.proof.reconciledVariance, 0.0);
  assert.equal(res.proof.isReconciled, true);

  // Stale checks & transpositions & JEs
  assert.equal(res.staleChecksCount, 1);
  assert.equal(res.staleChecksTotal, 1680.0);
  assert.equal(res.escheatmentRiskCount, 0);
  assert.equal(res.transpositions.length, 1);
  assert.equal(res.transpositions[0].absDifference, 90.0);
  assert.equal(res.adjustingEntries.length, 4);
  assert.equal(res.totalJeDebits, 1789.8);
  assert.equal(res.totalJeCredits, 1789.8);
  assert.equal(res.jeVariance, 0.0);
});

test('3. Pass 1 Exact matching disambiguates identical amounts using counterparty/description text overlap', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-10', description: 'ACH Credit Alpha Widgets', reference: 'R1', checkNumber: '', amount: 5000 },
    { id: 'B2', date: '2026-11-10', description: 'ACH Credit Beta Robotics', reference: 'R2', checkNumber: '', amount: 5000 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-10', description: 'Receipt Beta Robotics', reference: 'CR-1', checkNumber: '', glAccount: '1010', counterparty: 'Beta Robotics', amount: 5000 },
    { id: 'G2', date: '2026-11-10', description: 'Receipt Alpha Widgets', reference: 'CR-2', checkNumber: '', glAccount: '1010', counterparty: 'Alpha Widgets', amount: 5000 },
  ];

  const res = runBankReconciliation(bankLines, glLines, { statementEndDate: '2026-11-30' });
  assert.equal(res.stats.pass1Count, 2);
  const b1Match = res.matchedGroups.find((g) => g.bankLines[0].id === 'B1');
  const b2Match = res.matchedGroups.find((g) => g.bankLines[0].id === 'B2');
  assert.equal(b1Match.glLines[0].id, 'G2');
  assert.equal(b2Match.glLines[0].id, 'G1');
});

test('4. Pass 2 Clearing-lag window enforces dateWindowDays, allows check# up to 30d, and honors pennyTolerance', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-14', description: 'ACH Vendor A', reference: 'A1', checkNumber: '', amount: -1000.02 },
    { id: 'B2', date: '2026-11-25', description: 'Check #2050 Paid', reference: 'CHK-2050', checkNumber: '2050', amount: -750.0 },
    { id: 'B3', date: '2026-11-25', description: 'ACH Far Away', reference: 'FAR', checkNumber: '', amount: -300.0 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-10', description: 'Vendor A Payment', reference: 'AP-1', checkNumber: '', glAccount: '1010', counterparty: 'Vendor A', amount: -1000.0 },
    { id: 'G2', date: '2026-11-01', description: 'Check #2050 Vendor B', reference: 'CHK-2050', checkNumber: '2050', glAccount: '1010', counterparty: 'Vendor B', amount: -750.0 },
    { id: 'G3', date: '2026-11-05', description: 'Far Away Payment', reference: 'AP-3', checkNumber: '', glAccount: '1010', counterparty: 'Far Away', amount: -300.0 },
  ];

  const strict = runBankReconciliation(bankLines, glLines, {
    statementEndDate: '2026-11-30',
    dateWindowDays: 5,
    pennyTolerance: 0.0,
  });
  // Only Check #2050 matches (24d clearing lag allowed for exact check #). B1 fails penny tol; B3 fails 5d window.
  assert.equal(strict.stats.pass2Count, 1);
  assert.equal(strict.matchedGroups[0].bankLines[0].id, 'B2');

  const tolerant = runBankReconciliation(bankLines, glLines, {
    statementEndDate: '2026-11-30',
    dateWindowDays: 5,
    pennyTolerance: 0.05,
  });
  assert.equal(tolerant.stats.pass2Count, 2);
  const b1Match = tolerant.matchedGroups.find((g) => g.bankLines[0].id === 'B1');
  assert.equal(b1Match.glLines[0].id, 'G1');
  assert.equal(b1Match.variance, -0.02);
});

test('5. Pass 3 Many-to-One subset-sum matches 3-item Stripe payout and can be disabled with enableManyToOne=false', () => {
  const bankLines = [
    { id: 'B-STR', date: '2026-11-18', description: 'STRIPE PAYOUT #9942', reference: 'STR-9942', checkNumber: '', amount: 14820.0 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-15', description: 'Stripe Receipt 1', reference: 'S1', checkNumber: '', glAccount: '1010', counterparty: 'Cust 1', amount: 5240.0 },
    { id: 'G2', date: '2026-11-16', description: 'Stripe Receipt 2', reference: 'S2', checkNumber: '', glAccount: '1010', counterparty: 'Cust 2', amount: 6180.0 },
    { id: 'G3', date: '2026-11-16', description: 'Stripe Receipt 3', reference: 'S3', checkNumber: '', glAccount: '1010', counterparty: 'Cust 3', amount: 3400.0 },
    { id: 'G4', date: '2026-11-17', description: 'Unrelated Receipt', reference: 'S4', checkNumber: '', glAccount: '1010', counterparty: 'Other', amount: 999.0 },
  ];

  const enabled = runBankReconciliation(bankLines, glLines, {
    statementEndDate: '2026-11-30',
    enableManyToOne: true,
  });
  assert.equal(enabled.stats.pass3Count, 1);
  assert.equal(enabled.matchedGroups[0].glLines.length, 3);
  assert.equal(enabled.matchedGroups[0].glTotal, 14820.0);
  assert.equal(enabled.matchedGroups[0].variance, 0.0);
  assert.equal(enabled.depositsInTransit.length, 1);
  assert.equal(enabled.depositsInTransit[0].line.id, 'G4');

  const disabled = runBankReconciliation(bankLines, glLines, {
    statementEndDate: '2026-11-30',
    enableManyToOne: false,
  });
  assert.equal(disabled.stats.pass3Count, 0);
  assert.equal(disabled.unmatchedBank.length, 1);
  assert.equal(disabled.depositsInTransit.length, 4);
});

test('6. Divisible-by-9 scanner detects adjacent digit transpositions in both cash-increase and cash-decrease directions', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-20', description: 'Check #1174 Paid Northstar Legal', reference: 'CHK-1174', checkNumber: '1174', amount: -2450.0 },
    { id: 'B2', date: '2026-11-22', description: 'Check #1180 Paid Apex Electric', reference: 'CHK-1180', checkNumber: '1180', amount: -1830.0 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-18', description: 'Check #1174 Northstar Legal', reference: 'CHK-1174', checkNumber: '1174', glAccount: '1010', counterparty: 'Northstar Legal', amount: -2540.0 },
    { id: 'G2', date: '2026-11-20', description: 'Check #1180 Apex Electric', reference: 'CHK-1180', checkNumber: '1180', glAccount: '1010', counterparty: 'Apex Electric', amount: -1380.0 },
  ];

  const res = runBankReconciliation(bankLines, glLines, { statementEndDate: '2026-11-30' });
  assert.equal(res.transpositions.length, 2);

  // Check #1174: Bank -2450 vs GL -2540 -> Book overstated expense by $90 -> +$90 cash adj (DR Cash / CR Expense)
  assert.equal(res.transpositions[0].suggestedBookAdjustment, 90.0);
  assert.equal(res.transpositions[0].errorType, 'TRANSPOSITION');
  assert.match(res.transpositions[0].likelyTransposedDigits, /'45'.*'54'/);

  // Check #1180: Bank -1830 vs GL -1380 -> Book understated expense by $450 -> -$450 cash adj (DR Expense / CR Cash)
  assert.equal(res.transpositions[1].suggestedBookAdjustment, -450.0);
  assert.match(res.transpositions[1].likelyTransposedDigits, /'83'.*'38'/);

  // Verify JE directions
  const je1 = res.adjustingEntries.find((j) => j.reference === 'CHK-1174');
  const je2 = res.adjustingEntries.find((j) => j.reference === 'CHK-1180');
  assert.equal(je1.debitAccount, '1010 Cash - Operating');
  assert.equal(je1.amount, 90.0);
  assert.equal(je2.creditAccount, '1010 Cash - Operating');
  assert.equal(je2.amount, 450.0);
});

test('7. Dedicated transposition scanner detects 10x decimal slide errors (divisible by 9)', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-15', description: 'Check #3001 Paid Horizon Supply', reference: 'CHK-3001', checkNumber: '3001', amount: -2450.0 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-14', description: 'Check #3001 Horizon Supply', reference: 'CHK-3001', checkNumber: '3001', glAccount: '1010', counterparty: 'Horizon Supply', amount: -245.0 },
  ];

  const scan = scanTranspositions(bankLines, glLines, { dateWindowDays: 5 });
  assert.equal(scan.transpositions.length, 1);
  assert.equal(scan.transpositions[0].errorType, 'SLIDE_ERROR');
  assert.equal(scan.transpositions[0].divisibleBy9, true);
  assert.equal(scan.transpositions[0].absDifference, 2205.0);
  assert.equal(scan.transpositions[0].suggestedBookAdjustment, -2205.0);
  assert.match(detectTransposedDigits(-2450, -245), /Decimal slide error \(10x shift/);
});

test('8. Non-divisible-by-9 variance is not flagged as a transposition error', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-15', description: 'Check #3002 Paid Acme Corp', reference: 'CHK-3002', checkNumber: '3002', amount: -1250.0 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-14', description: 'Check #3002 Acme Corp', reference: 'CHK-3002', checkNumber: '3002', glAccount: '1010', counterparty: 'Acme Corp', amount: -1200.0 },
  ];

  const scan = scanTranspositions(bankLines, glLines);
  assert.equal(scan.transpositions.length, 0);
});

test('9. Bank line auto-classifier distinguishes BANK_FEE (including WIRE TRANSFER FEE) from NSF_RETURN, INTEREST_CREDIT, and PRIOR_PERIOD_CLEARED', () => {
  assert.equal(
    autoClassifyBankLine({ description: 'CHASE OUTGOING DOMESTIC WIRE TRANSFER FEE', reference: 'FEE-1', amount: -35 }).classification,
    'BANK_FEE',
  );
  assert.equal(
    autoClassifyBankLine({ description: 'NSF RETURNED CHECK #8821', reference: 'NSF-1', amount: -1450 }).classification,
    'NSF_RETURN',
  );
  assert.equal(
    autoClassifyBankLine({ description: 'SWEEP INTEREST CREDIT NOV 2026', reference: 'INT-1', amount: 214.8 }).classification,
    'INTEREST_CREDIT',
  );
  assert.equal(
    autoClassifyBankLine({ description: 'Check #1041 Paid (Prior Period O/S Check)', reference: 'CHK-1041', amount: -1200 }).classification,
    'PRIOR_PERIOD_CLEARED',
  );
  assert.equal(
    autoClassifyBankLine({ description: 'Misc Credit Memo', reference: 'CM-1', amount: 500 }).classification,
    'UNRECORDED_DEPOSIT',
  );
  assert.equal(
    autoClassifyBankLine({ description: 'Unrecognized ACH Debit', reference: 'ACH-9', amount: -200 }).classification,
    'UNRECORDED_WITHDRAWAL',
  );
});

test('10. Stale check aging classifies CURRENT (<60d), WATCH_60 (60-90d), STALE_90 (>90d), and ESCHEAT_180 (>=180d)', () => {
  const glLines = [
    { id: 'G-CUR', date: '2026-11-20', description: 'Check #1001', reference: 'CHK-1001', checkNumber: '1001', glAccount: '1010', counterparty: 'V1', amount: -100 },
    { id: 'G-W60', date: '2026-09-25', description: 'Check #1002', reference: 'CHK-1002', checkNumber: '1002', glAccount: '1010', counterparty: 'V2', amount: -200 },
    { id: 'G-S90', date: '2026-08-12', description: 'Check #1003', reference: 'CHK-1003', checkNumber: '1003', glAccount: '1010', counterparty: 'V3', amount: -300 },
    { id: 'G-E180', date: '2026-05-01', description: 'Check #1004', reference: 'CHK-1004', checkNumber: '1004', glAccount: '1010', counterparty: 'V4', amount: -400 },
  ];

  const res = runBankReconciliation([], glLines, {
    statementEndDate: '2026-11-30',
    endingBankBalance: 10000,
    endingGlBalance: 9000,
    staleCheckDays: 90,
    escheatCheckDays: 180,
  });

  const byId = Object.fromEntries(res.outstandingChecks.map((c) => [c.line.id, c]));
  assert.equal(byId['G-CUR'].staleStatus, 'CURRENT');
  assert.equal(byId['G-W60'].staleStatus, 'WATCH_60');
  assert.equal(byId['G-S90'].staleStatus, 'STALE_90');
  assert.equal(byId['G-S90'].daysOutstanding, 110);
  assert.equal(byId['G-E180'].staleStatus, 'ESCHEAT_180');
  assert.equal(byId['G-E180'].daysOutstanding, 213);

  assert.equal(res.staleChecksCount, 2); // STALE_90 + ESCHEAT_180
  assert.equal(res.escheatmentRiskCount, 1);
  assert.equal(res.staleChecksTotal, 700.0);
  assert.equal(res.proof.isReconciled, true);
});

test('11. BANK_ERROR override adjusts Bank Side (not Book Side) and ties out to $0.00', () => {
  const bankLines = [
    { id: 'B-ERR', date: '2026-11-28', description: 'Erroneous Bank Charge', reference: 'ERR-1', checkNumber: '', amount: -250.0 },
  ];

  const res = runBankReconciliation(
    bankLines,
    [],
    {
      statementEndDate: '2026-11-30',
      endingBankBalance: 9750.0,
      endingGlBalance: 10000.0,
    },
    {
      bankClassOverrides: { 'B-ERR': 'BANK_ERROR' },
    },
  );

  assert.equal(res.proof.bankErrorsTotal, 250.0);
  assert.equal(res.proof.adjustedBankBalance, 10000.0);
  assert.equal(res.proof.adjustedBookBalance, 10000.0);
  assert.equal(res.proof.reconciledVariance, 0.0);
  assert.equal(res.proof.isReconciled, true);
  assert.equal(res.adjustingEntries.length, 0);
});

test('12. BOOK_VOID_REVERSAL override reverses stale check to Book Cash and generates balanced BOOK_VOID JE', () => {
  const glLines = [
    { id: 'G-OLD', date: '2026-04-01', description: 'Check #900 Stale', reference: 'CHK-900', checkNumber: '900', glAccount: '1010', counterparty: 'Old Vendor', amount: -500.0 },
  ];

  const res = runBankReconciliation(
    [],
    glLines,
    {
      statementEndDate: '2026-11-30',
      endingBankBalance: 10000.0,
      endingGlBalance: 9500.0,
    },
    {
      glClassOverrides: { 'G-OLD': 'BOOK_VOID_REVERSAL' },
    },
  );

  assert.equal(res.proof.outstandingChecksCount, 0);
  assert.equal(res.proof.otherBookAdjTotal, 500.0);
  assert.equal(res.proof.adjustedBankBalance, 10000.0);
  assert.equal(res.proof.adjustedBookBalance, 10000.0);
  assert.equal(res.proof.isReconciled, true);
  assert.equal(res.adjustingEntries.length, 1);
  assert.equal(res.adjustingEntries[0].category, 'BOOK_VOID');
  assert.equal(res.adjustingEntries[0].debitAccount, '1010 Cash - Operating');
  assert.equal(res.adjustingEntries[0].creditAccount, '2000 Accounts Payable');
  assert.equal(res.adjustingEntries[0].amount, 500.0);
});

test('13. Manual match and force-unmatched overrides take precedence over auto-matching', () => {
  const bankLines = [
    { id: 'B1', date: '2026-11-10', description: 'Same Day ACH', reference: 'A1', checkNumber: '', amount: 1000 },
    { id: 'B2', date: '2026-11-28', description: 'Manual Wire', reference: 'W1', checkNumber: '', amount: 2000 },
  ];
  const glLines = [
    { id: 'G1', date: '2026-11-10', description: 'Same Day ACH', reference: 'A1', checkNumber: '', glAccount: '1010', counterparty: 'C1', amount: 1000 },
    { id: 'G2', date: '2026-11-01', description: 'Manual Wire Receipt', reference: 'W9', checkNumber: '', glAccount: '1010', counterparty: 'C2', amount: 2000 },
  ];

  const res = runBankReconciliation(
    bankLines,
    glLines,
    { statementEndDate: '2026-11-30', dateWindowDays: 5 },
    {
      manualMatches: [{ id: 'MM-1', bankIds: ['B2'], glIds: ['G2'], note: 'Wire confirmed by controller' }],
      forceUnmatchedBankIds: ['B1'],
      forceUnmatchedGlIds: ['G1'],
    },
  );

  assert.equal(res.stats.manualCount, 1);
  assert.equal(res.stats.pass1Count, 0);
  assert.equal(res.unmatchedBank.length, 1);
  assert.equal(res.unmatchedGl.length, 1);
});

test('14. QBO, Xero, and NetSuite ERP Adjusting JE CSV exports are balanced (DR === CR to $0.00)', () => {
  const bankParsed = parseBankCsv(fs.readFileSync(SAMPLE_BANK_PATH, 'utf8'));
  const glParsed = parseGlCsv(fs.readFileSync(SAMPLE_GL_PATH, 'utf8'));
  const res = runBankReconciliation(bankParsed.lines, glParsed.lines, {
    statementEndDate: '2026-11-30',
    endingBankBalance: bankParsed.detectedEndingBalance,
    endingGlBalance: glParsed.detectedEndingBalance,
  });

  // QBO: Debits column === Credits column
  const qboRows = parseCsvRows(buildAdjustingJeCsv(res, 'qbo', 'Meridian Precision Logistics Inc.'));
  assert.deepEqual(qboRows[0], ['JournalNo', 'JournalDate', 'AccountName', 'Debits', 'Credits', 'Description', 'Name']);
  assert.equal(qboRows.length, 1 + 8); // 4 JEs * 2 lines
  const qboDr = round2(qboRows.slice(1).reduce((s, r) => s + (Number(r[3]) || 0), 0));
  const qboCr = round2(qboRows.slice(1).reduce((s, r) => s + (Number(r[4]) || 0), 0));
  assert.equal(qboDr, 1789.8);
  assert.equal(qboCr, 1789.8);

  // Xero: Signed *Amount column sums to exactly 0.00
  const xeroRows = parseCsvRows(buildAdjustingJeCsv(res, 'xero', 'Meridian Precision Logistics Inc.'));
  assert.equal(xeroRows[0][0], '*Narration');
  assert.equal(xeroRows[0][3], '*AccountCode');
  assert.equal(xeroRows.length, 1 + 8);
  const xeroNet = round2(xeroRows.slice(1).reduce((s, r) => s + Number(r[5]), 0));
  assert.equal(xeroNet, 0.0);

  // NetSuite: Debit === Credit
  const nsRows = parseCsvRows(buildAdjustingJeCsv(res, 'netsuite', 'Meridian Precision Logistics Inc.'));
  assert.deepEqual(nsRows[0], ['External ID', 'TranDate', 'Subsidiary', 'Account', 'Debit', 'Credit', 'Memo', 'Entity']);
  const nsDr = round2(nsRows.slice(1).reduce((s, r) => s + (Number(r[4]) || 0), 0));
  const nsCr = round2(nsRows.slice(1).reduce((s, r) => s + (Number(r[5]) || 0), 0));
  assert.equal(nsDr, 1789.8);
  assert.equal(nsCr, 1789.8);

  // JSON JE payload check
  const jeJson = buildAdjustingJeJson(res, 'qbo', 'Meridian Precision Logistics Inc.');
  assert.equal(jeJson.isBalanced, true);
  assert.equal(jeJson.variance, 0);
  assert.equal(jeJson.lineCount, 8);
});

test('15. Reconcile Markdown and CSV formatters include GAAP proof, Pass 3 batch, transposition, and stale aging', () => {
  const bankParsed = parseBankCsv(fs.readFileSync(SAMPLE_BANK_PATH, 'utf8'));
  const glParsed = parseGlCsv(fs.readFileSync(SAMPLE_GL_PATH, 'utf8'));
  const res = runBankReconciliation(bankParsed.lines, glParsed.lines, {
    statementEndDate: '2026-11-30',
    endingBankBalance: bankParsed.detectedEndingBalance,
    endingGlBalance: glParsed.detectedEndingBalance,
  });

  const md = formatReconcileMarkdown(res);
  assert.match(md, /RECONCILED \(\$0\.00 EXACT TIE-OUT\)/);
  assert.match(md, /\$254,735\.20/);
  assert.match(md, /STRIPE TRANSFER PAYOUT BATCH/);
  assert.match(md, /STALE_90/);
  assert.match(md, /Digits '45' ↔ '54' transposed/);

  const csv = formatReconcileCsv(res);
  const rows = parseCsvRows(csv);
  assert.equal(rows[0][0], 'Section');
  assert.ok(rows.some((r) => r[0] === 'PROOF' && r[1] === 'RECONCILED_$0.00'));
  assert.ok(rows.some((r) => r[0] === 'MATCHED' && r[1] === 'PASS_3_MANY_TO_ONE'));
  assert.ok(rows.some((r) => r[0] === 'UNMATCHED_GL' && r[1] === 'OUTSTANDING_CHECK:STALE_90'));
});

test('16. CLI reconcile supports markdown, json, csv and passes --fail-on-variance on $0.00 sample close', () => {
  const rMd = runCli(['reconcile', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--window-days', '5', '--fail-on-variance']);
  assert.equal(rMd.status, 0);
  assert.match(rMd.stdout, /RECONCILED \(\$0\.00 EXACT TIE-OUT\)/);

  const rJson = runCli(['reconcile', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--format', 'json', '--fail-on-variance']);
  assert.equal(rJson.status, 0);
  const data = JSON.parse(rJson.stdout);
  assert.equal(data.proof.isReconciled, true);
  assert.equal(data.proof.reconciledVariance, 0);
  assert.equal(data.stats.pass3Count, 1);

  const rCsv = runCli(['reconcile', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--format', 'csv']);
  assert.equal(rCsv.status, 0);
  assert.match(rCsv.stdout, /PROOF,RECONCILED_\$0\.00/);
});

test('17. CLI reconcile --fail-on-variance exits with code 2 when an open variance exists', () => {
  const res = runCli([
    'reconcile',
    SAMPLE_BANK_PATH,
    SAMPLE_GL_PATH,
    '--bank-ending',
    '248500.00',
    '--fail-on-variance',
  ]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Variance gate failed/);
  assert.match(res.stdout, /VARIANCE OPEN/);
});

test('18. CLI je generates QBO, Xero, NetSuite CSV, Markdown, JSON, and writes to -o file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bankrec-cli-'));
  const outPath = path.join(tmpDir, 'nested', 'netsuite_aje.csv');

  try {
    const rNs = runCli([
      'je',
      SAMPLE_BANK_PATH,
      SAMPLE_GL_PATH,
      '--erp',
      'netsuite',
      '--entity',
      'Meridian Precision Logistics Inc.',
      '-o',
      outPath,
    ]);
    assert.equal(rNs.status, 0);
    assert.ok(fs.existsSync(outPath));
    const saved = fs.readFileSync(outPath, 'utf8');
    assert.match(saved, /^External ID,TranDate,Subsidiary,Account,Debit,Credit,Memo,Entity/m);
    assert.match(saved, /6420 Bank Service & Wire Fees,35\.00/);

    const rMd = runCli(['je', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--erp', 'xero', '--format', 'markdown']);
    assert.equal(rMd.status, 0);
    assert.match(rMd.stdout, /Balanced Check \(DR === CR\)/);
    assert.match(rMd.stdout, /\$1,789\.80/);

    const rJson = runCli(['je', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--erp', 'qbo', '--format', 'json']);
    assert.equal(rJson.status, 0);
    const parsed = JSON.parse(rJson.stdout);
    assert.equal(parsed.isBalanced, true);
    assert.equal(parsed.totalDebits, 1789.8);
    assert.equal(parsed.totalCredits, 1789.8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. CLI transposition detects Check #1174 in markdown/json/csv and exits code 2 with --fail-on-findings', () => {
  const rMd = runCli(['transposition', SAMPLE_BANK_PATH, SAMPLE_GL_PATH]);
  assert.equal(rMd.status, 0);
  assert.match(rMd.stdout, /TRN-01/);
  assert.match(rMd.stdout, /Check #1174/);
  assert.match(rMd.stdout, /Digits '45' ↔ '54' transposed/);

  const rJson = runCli(['transposition', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--format', 'json', '--fail-on-findings']);
  assert.equal(rJson.status, 2);
  const data = JSON.parse(rJson.stdout);
  assert.equal(data.findingCount, 1);
  assert.equal(data.transpositions[0].absDifference, 90);

  const rCsv = runCli(['transposition', SAMPLE_BANK_PATH, SAMPLE_GL_PATH, '--format', 'csv']);
  assert.equal(rCsv.status, 0);
  assert.match(rCsv.stdout, /^ID,ErrorType,CheckOrRef/m);
  assert.match(rCsv.stdout, /TRN-01,TRANSPOSITION,CHK-1174/);
});

test('20. CLI supports --version, --help, and returns exit code 1 on invalid command or missing file', () => {
  const v = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(v, '1.0.0');

  const h = runCli(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /bank-gl-reconciler v1\.0\.0/);

  const badCmd = runCli(['unknown-cmd']);
  assert.equal(badCmd.status, 1);
  assert.match(badCmd.stderr, /Unknown command/);

  const missingFile = runCli(['reconcile', 'does-not-exist-bank.csv', SAMPLE_GL_PATH]);
  assert.equal(missingFile.status, 1);
  assert.match(missingFile.stderr, /File not found/);
});
