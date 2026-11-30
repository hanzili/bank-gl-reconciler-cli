/**
 * Balanced Adjusting Journal Entry (DR === CR to $0.00) formatters for
 * QuickBooks Online (qbo), Xero (xero), and Oracle NetSuite (netsuite) CSV,
 * plus Markdown and JSON output.
 */

import { csvCell, formatCurrency, normalizeErpFormat, round2 } from './utils.mjs';

export function buildAdjustingJeCsv(result, erpFormat = 'qbo', entityName = 'Meridian Precision Logistics Inc.') {
  const format = normalizeErpFormat(erpFormat);
  const lines = [];

  if (format === 'qbo') {
    lines.push(
      ['JournalNo', 'JournalDate', 'AccountName', 'Debits', 'Credits', 'Description', 'Name'].join(','),
    );
    for (const je of result.adjustingEntries) {
      lines.push(
        [
          csvCell(je.jeNumber),
          csvCell(je.date),
          csvCell(je.debitAccount),
          je.amount.toFixed(2),
          '',
          csvCell(je.description),
          csvCell(je.counterparty),
        ].join(','),
      );
      lines.push(
        [
          csvCell(je.jeNumber),
          csvCell(je.date),
          csvCell(je.creditAccount),
          '',
          je.amount.toFixed(2),
          csvCell(je.description),
          csvCell(je.counterparty),
        ].join(','),
      );
    }
  } else if (format === 'xero') {
    lines.push(
      [
        '*Narration',
        '*Date',
        'Description',
        '*AccountCode',
        '*TaxRate',
        '*Amount',
        'TrackingName1',
        'TrackingOption1',
      ].join(','),
    );
    for (const je of result.adjustingEntries) {
      const drCode = je.debitAccount.split(/\s+/)[0] || je.debitAccount;
      const crCode = je.creditAccount.split(/\s+/)[0] || je.creditAccount;
      lines.push(
        [
          csvCell(`${je.jeNumber} Bank Rec Adjustment`),
          csvCell(je.date),
          csvCell(je.description),
          csvCell(drCode),
          'Tax Exempt (0%)',
          je.amount.toFixed(2),
          'Entity',
          csvCell(entityName),
        ].join(','),
      );
      lines.push(
        [
          csvCell(`${je.jeNumber} Bank Rec Adjustment`),
          csvCell(je.date),
          csvCell(je.description),
          csvCell(crCode),
          'Tax Exempt (0%)',
          (-je.amount).toFixed(2),
          'Entity',
          csvCell(entityName),
        ].join(','),
      );
    }
  } else {
    // NetSuite Journal Entry CSV
    lines.push(
      ['External ID', 'TranDate', 'Subsidiary', 'Account', 'Debit', 'Credit', 'Memo', 'Entity'].join(','),
    );
    for (const je of result.adjustingEntries) {
      lines.push(
        [
          csvCell(`BANKREC-${je.date}-${je.jeNumber}`),
          csvCell(je.date),
          csvCell(entityName),
          csvCell(je.debitAccount),
          je.amount.toFixed(2),
          '',
          csvCell(je.description),
          csvCell(je.counterparty),
        ].join(','),
      );
      lines.push(
        [
          csvCell(`BANKREC-${je.date}-${je.jeNumber}`),
          csvCell(je.date),
          csvCell(entityName),
          csvCell(je.creditAccount),
          '',
          je.amount.toFixed(2),
          csvCell(je.description),
          csvCell(je.counterparty),
        ].join(','),
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatAdjustingJeMarkdown(result, erpFormat = 'qbo', entityName = 'Meridian Precision Logistics Inc.') {
  const format = normalizeErpFormat(erpFormat);
  const out = [];

  out.push('# Bank Reconciliation Adjusting Journal Entries');
  out.push('');
  out.push(
    `- **Entity:** ${entityName} | **Close Date:** \`${result.config.statementEndDate}\` | **ERP Target:** \`${format.toUpperCase()}\``,
  );
  out.push(
    `- **Journal Entries:** ${result.adjustingEntries.length} (${result.adjustingEntries.length * 2} balanced DR/CR lines) | **Total Debits:** **${formatCurrency(result.totalJeDebits)}** | **Total Credits:** **${formatCurrency(result.totalJeCredits)}** | **Variance:** **${formatCurrency(result.jeVariance)}**`,
  );
  out.push('');

  if (result.adjustingEntries.length === 0) {
    out.push('_No book-side adjusting journal entries required for this period._');
    out.push('');
    return out.join('\n');
  }

  out.push('| JE # | Date | Category | Account | Debit | Credit | Description |');
  out.push('| --- | --- | --- | --- | ---: | ---: | --- |');

  for (const je of result.adjustingEntries) {
    out.push(
      `| \`${je.jeNumber}\` | ${je.date} | \`${je.category}\` | ${je.debitAccount} | ${formatCurrency(je.amount)} | | ${je.description} |`,
    );
    out.push(
      `| \`${je.jeNumber}\` | ${je.date} | \`${je.category}\` | ${je.creditAccount} | | ${formatCurrency(je.amount)} | ${je.description} |`,
    );
  }

  out.push(
    `| **TOTAL** | | | **Balanced Check (DR === CR)** | **${formatCurrency(result.totalJeDebits)}** | **${formatCurrency(result.totalJeCredits)}** | Variance: **${formatCurrency(result.jeVariance)}** |`,
  );
  out.push('');
  return out.join('\n');
}

export function buildAdjustingJeJson(result, erpFormat = 'qbo', entityName = 'Meridian Precision Logistics Inc.') {
  const format = normalizeErpFormat(erpFormat);
  const rows = [];
  for (const je of result.adjustingEntries) {
    rows.push({
      jeNumber: je.jeNumber,
      date: je.date,
      category: je.category,
      account: je.debitAccount,
      debit: round2(je.amount),
      credit: 0,
      description: je.description,
      reference: je.reference,
      counterparty: je.counterparty,
      sourceLineId: je.sourceLineId,
    });
    rows.push({
      jeNumber: je.jeNumber,
      date: je.date,
      category: je.category,
      account: je.creditAccount,
      debit: 0,
      credit: round2(je.amount),
      description: je.description,
      reference: je.reference,
      counterparty: je.counterparty,
      sourceLineId: je.sourceLineId,
    });
  }

  return {
    entityName,
    statementEndDate: result.config.statementEndDate,
    erpFormat: format,
    entryCount: result.adjustingEntries.length,
    lineCount: rows.length,
    totalDebits: result.totalJeDebits,
    totalCredits: result.totalJeCredits,
    variance: result.jeVariance,
    isBalanced: Math.abs(result.jeVariance) < 0.005,
    entries: result.adjustingEntries,
    lines: rows,
  };
}
