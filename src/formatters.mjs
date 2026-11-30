/**
 * Output formatters (Markdown, CSV, JSON) for reconcile and transposition commands.
 */

import { csvCell, formatCurrency, formatSignedCurrency } from './utils.mjs';

export function formatReconcileMarkdown(result, options = {}) {
  const entityName = options.entityName || 'Meridian Precision Logistics Inc.';
  const { proof, stats } = result;
  const statusLabel = proof.isReconciled
    ? 'RECONCILED ($0.00 EXACT TIE-OUT)'
    : `VARIANCE OPEN (${formatSignedCurrency(proof.reconciledVariance)})`;

  const out = [];
  out.push('# Bank-to-GL Cash Reconciliation & GAAP Proof Report');
  out.push('');
  out.push(
    `- **Entity:** ${entityName} | **Close Date:** \`${result.config.statementEndDate}\` | **Cash Account:** \`${result.config.cashAccountName}\``,
  );
  out.push(
    `- **Proof Status:** **${statusLabel}** | **Reconciled Variance:** **${formatCurrency(proof.reconciledVariance)}**`,
  );
  out.push(
    `- **3-Pass Auto-Matcher:** **${stats.matchRatePct.toFixed(2)}%** matched (${stats.matchedBankCount}/${stats.totalBankLines} Bank lines, ${stats.matchedGlCount}/${stats.totalGlLines} GL lines) — Pass 1 Exact: **${stats.pass1Count}** | Pass 2 Clearing-Lag Window (\`±${result.config.dateWindowDays}d\`): **${stats.pass2Count}** | Pass 3 Many-to-One Batch: **${stats.pass3Count}**`,
  );
  out.push(
    `- **Diagnostics:** Divisible-by-9 Transposition/Slide Findings: **${result.transpositions.length}** | Stale Checks (>${result.config.staleCheckDays}d): **${result.staleChecksCount}** (${formatCurrency(result.staleChecksTotal)}) | Escheatment Risk (>=${result.config.escheatCheckDays}d): **${result.escheatmentRiskCount}** | Adjusting JEs: **${result.adjustingEntries.length}** (${formatCurrency(result.totalJeDebits)} DR = CR)`,
  );
  out.push('');

  out.push('## GAAP Bank-to-Book Proof Schedule');
  out.push('');
  out.push('| Bank Side | Amount | Book Side (GL) | Amount |');
  out.push('| --- | ---: | --- | ---: |');
  out.push(
    `| Ending Bank Statement Balance | ${formatCurrency(proof.endingBankBalance)} | Ending Unadjusted GL Balance | ${formatCurrency(proof.endingGlBalance)} |`,
  );
  out.push(
    `| (+) Deposits in Transit (${proof.depositsInTransitCount}) | +${formatCurrency(proof.depositsInTransitTotal)} | (+) Interest Credits | +${formatCurrency(proof.interestCreditsTotal)} |`,
  );
  out.push(
    `| (-) Outstanding Checks (${proof.outstandingChecksCount}) | -${formatCurrency(proof.outstandingChecksTotal)} | (-) Bank Service / Wire Fees | -${formatCurrency(proof.bankFeesTotal)} |`,
  );
  out.push(
    `| (+/-) Bank Errors | ${formatSignedCurrency(proof.bankErrorsTotal)} | (-) NSF / Returned Checks | -${formatCurrency(proof.nsfReturnsTotal)} |`,
  );
  out.push(
    `| | | (+/-) Transposition Corrections | ${formatSignedCurrency(proof.transpositionCorrectionTotal)} |`,
  );
  out.push(
    `| | | (+/-) Other Book Adjustments | ${formatSignedCurrency(proof.otherBookAdjTotal)} |`,
  );
  out.push(
    `| **Adjusted Bank Balance** | **${formatCurrency(proof.adjustedBankBalance)}** | **Adjusted Book Balance** | **${formatCurrency(proof.adjustedBookBalance)}** |`,
  );
  out.push(
    `| **Reconciled Variance** | **${formatCurrency(proof.reconciledVariance)}** | **Status** | **${proof.isReconciled ? 'PASS ($0.00)' : 'FAIL'}** |`,
  );
  out.push('');

  // Pass 3 Many-to-One matches highlight
  const batchMatches = result.matchedGroups.filter((m) => m.method === 'PASS_3_MANY_TO_ONE');
  if (batchMatches.length > 0) {
    out.push('## Pass 3 Many-to-One Batch Payout Matches');
    out.push('');
    out.push('| Group | Bank Date | Bank Description | Bank Amount | GL Receipts Matched | Variance |');
    out.push('| --- | --- | --- | ---: | --- | ---: |');
    for (const m of batchMatches) {
      const bank = m.bankLines[0];
      const glDetail = m.glLines
        .map((g) => `${g.reference} (${formatCurrency(g.amount)})`)
        .join(' + ');
      out.push(
        `| \`${m.id}\` | ${bank.date} | ${bank.description} | ${formatCurrency(m.bankTotal)} | ${glDetail} | ${formatCurrency(m.variance)} |`,
      );
    }
    out.push('');
  }

  // Transpositions
  if (result.transpositions.length > 0) {
    out.push('## Divisible-by-9 Transposition & Slide Diagnostics');
    out.push('');
    out.push('| ID | Type | Ref / Check | Bank Cleared | GL Booked | Book Adj | Pattern |');
    out.push('| --- | --- | --- | ---: | ---: | ---: | --- |');
    for (const tr of result.transpositions) {
      const ref = tr.bankLine.checkNumber ? `Check #${tr.bankLine.checkNumber}` : tr.bankLine.reference;
      out.push(
        `| \`${tr.id}\` | \`${tr.errorType}\` | ${ref} | ${formatCurrency(tr.bankLine.amount)} | ${formatCurrency(tr.glLine.amount)} | ${formatSignedCurrency(tr.suggestedBookAdjustment)} | ${tr.likelyTransposedDigits} |`,
      );
    }
    out.push('');
  }

  // Deposits in Transit
  if (result.depositsInTransit.length > 0) {
    out.push('## Deposits in Transit (GL Receipts Awaiting Bank Clearing)');
    out.push('');
    out.push('| GL Date | Ref | Description | Days O/S | Amount |');
    out.push('| --- | --- | --- | ---: | ---: |');
    for (const d of result.depositsInTransit) {
      out.push(
        `| ${d.line.date} | \`${d.line.reference}\` | ${d.line.description} | ${d.daysOutstanding}d | ${formatCurrency(d.line.amount)} |`,
      );
    }
    out.push('');
  }

  // Outstanding Checks & Stale/Escheatment Aging
  if (result.outstandingChecks.length > 0) {
    out.push('## Outstanding Checks & Stale / Escheatment Aging');
    out.push('');
    out.push('| Issue Date | Check / Ref | Payee / Description | Days O/S | Aging Flag | Amount |');
    out.push('| --- | --- | --- | ---: | --- | ---: |');
    for (const c of result.outstandingChecks) {
      const chkRef = c.line.checkNumber ? `#${c.line.checkNumber}` : c.line.reference;
      out.push(
        `| ${c.line.date} | \`${chkRef}\` | ${c.line.description} | ${c.daysOutstanding}d | \`${c.staleStatus}\` | ${formatCurrency(Math.abs(c.line.amount))} |`,
      );
    }
    out.push('');
  }

  // Unmatched Bank Items
  if (result.unmatchedBank.length > 0) {
    out.push('## Unmatched Bank Statement Items');
    out.push('');
    out.push('| Bank Date | Ref | Classification | Amount | Book Effect | Description |');
    out.push('| --- | --- | --- | ---: | ---: | --- |');
    for (const b of result.unmatchedBank) {
      out.push(
        `| ${b.line.date} | \`${b.line.reference}\` | \`${b.classification}\` | ${formatCurrency(b.line.amount)} | ${formatSignedCurrency(b.bookAdjustmentEffect)} | ${b.line.description} |`,
      );
    }
    out.push('');
  }

  // Adjusting Journal Entries summary
  if (result.adjustingEntries.length > 0) {
    out.push('## Adjusting Journal Entries Summary (`DR === CR`)');
    out.push('');
    out.push('| JE # | Category | Debit Account | Credit Account | Amount | Description |');
    out.push('| --- | --- | --- | --- | ---: | --- |');
    for (const je of result.adjustingEntries) {
      out.push(
        `| \`${je.jeNumber}\` | \`${je.category}\` | ${je.debitAccount} | ${je.creditAccount} | ${formatCurrency(je.amount)} | ${je.description} |`,
      );
    }
    out.push('');
  }

  return out.join('\n');
}

export function formatReconcileCsv(result) {
  const { proof } = result;
  const rows = [
    ['Section', 'Status', 'Date', 'Reference', 'Description', 'Amount', 'AuditNote'].join(','),
    [
      'PROOF',
      proof.isReconciled ? 'RECONCILED_$0.00' : 'VARIANCE_OPEN',
      result.config.statementEndDate,
      'ADJUSTED_BANK',
      'Adjusted Bank Balance',
      proof.adjustedBankBalance.toFixed(2),
      `Ending Bank ${formatCurrency(proof.endingBankBalance)} + DIT ${formatCurrency(proof.depositsInTransitTotal)} - O/S Checks ${formatCurrency(proof.outstandingChecksTotal)} + Bank Errors ${formatCurrency(proof.bankErrorsTotal)}`,
    ]
      .map(csvCell)
      .join(','),
    [
      'PROOF',
      proof.isReconciled ? 'RECONCILED_$0.00' : 'VARIANCE_OPEN',
      result.config.statementEndDate,
      'ADJUSTED_BOOK',
      'Adjusted Book Balance',
      proof.adjustedBookBalance.toFixed(2),
      `Ending GL ${formatCurrency(proof.endingGlBalance)} + Interest ${formatCurrency(proof.interestCreditsTotal)} - Fees ${formatCurrency(proof.bankFeesTotal)} - NSF ${formatCurrency(proof.nsfReturnsTotal)} + Transp ${formatCurrency(proof.transpositionCorrectionTotal)} | Variance ${formatCurrency(proof.reconciledVariance)}`,
    ]
      .map(csvCell)
      .join(','),
  ];

  for (const g of result.matchedGroups) {
    rows.push(
      [
        'MATCHED',
        g.method,
        g.bankLines[0]?.date || '',
        g.bankLines.map((b) => b.reference).join(' / '),
        g.bankLines.map((b) => b.description).join(' | '),
        g.bankTotal.toFixed(2),
        g.note,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  for (const b of result.unmatchedBank) {
    rows.push(
      [
        'UNMATCHED_BANK',
        b.classification,
        b.line.date,
        b.line.reference,
        b.line.description,
        b.line.amount.toFixed(2),
        b.autoReason,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  for (const g of result.unmatchedGl) {
    rows.push(
      [
        'UNMATCHED_GL',
        `${g.classification}${g.classification === 'OUTSTANDING_CHECK' ? `:${g.staleStatus}` : ''}`,
        g.line.date,
        g.line.reference,
        g.line.description,
        g.line.amount.toFixed(2),
        `${g.daysOutstanding}d O/S — ${g.autoReason}`,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  return `${rows.join('\n')}\n`;
}

export function formatTranspositionsMarkdown(scanResult, meta = {}) {
  const { transpositions } = scanResult;
  const out = [];
  out.push('# Divisible-by-9 Transposition & Slide Error Scan');
  out.push('');
  out.push(
    `- **Unmatched Pool Scanned:** ${meta.unmatchedBankCount ?? 0} Bank lines × ${meta.unmatchedGlCount ?? 0} GL lines | **Candidates Found:** **${transpositions.length}**`,
  );
  out.push('');

  if (transpositions.length === 0) {
    out.push('_No divisible-by-9 digit transposition or decimal slide candidates detected across unmatched lines._');
    out.push('');
    return out.join('\n');
  }

  out.push('| ID | Type | Ref / Check | Bank Date | Bank Amount | GL Date | GL Amount | Variance | Book Adj | Pattern |');
  out.push('| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- |');
  for (const tr of transpositions) {
    const ref = tr.bankLine.checkNumber ? `Check #${tr.bankLine.checkNumber}` : tr.bankLine.reference;
    out.push(
      `| \`${tr.id}\` | \`${tr.errorType}\` | ${ref} | ${tr.bankLine.date} | ${formatCurrency(tr.bankLine.amount)} | ${tr.glLine.date} | ${formatCurrency(tr.glLine.amount)} | ${formatCurrency(tr.absDifference)} | ${formatSignedCurrency(tr.suggestedBookAdjustment)} | ${tr.likelyTransposedDigits} |`,
    );
  }
  out.push('');
  for (const tr of transpositions) {
    out.push(`- **${tr.id}:** ${tr.explanation}`);
  }
  out.push('');
  return out.join('\n');
}

export function formatTranspositionsCsv(scanResult) {
  const rows = [
    [
      'ID',
      'ErrorType',
      'CheckOrRef',
      'BankDate',
      'BankAmount',
      'GlDate',
      'GlAmount',
      'Difference',
      'AbsDifference',
      'DivisibleBy9',
      'SuggestedBookAdjustment',
      'Pattern',
      'Explanation',
    ].join(','),
  ];

  for (const tr of scanResult.transpositions) {
    const ref = tr.bankLine.checkNumber ? `CHK-${tr.bankLine.checkNumber}` : tr.bankLine.reference;
    rows.push(
      [
        tr.id,
        tr.errorType,
        ref,
        tr.bankLine.date,
        tr.bankLine.amount.toFixed(2),
        tr.glLine.date,
        tr.glLine.amount.toFixed(2),
        tr.difference.toFixed(2),
        tr.absDifference.toFixed(2),
        String(tr.divisibleBy9),
        tr.suggestedBookAdjustment.toFixed(2),
        tr.likelyTransposedDigits,
        tr.explanation,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  return `${rows.join('\n')}\n`;
}
