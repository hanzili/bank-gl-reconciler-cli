/**
 * Zero-dependency RFC-4180 CSV parser and auto-column-mapping loader for
 * Bank Statements (Chase, Mercury, BofA, SVB, generic) and GL Cash Subledgers
 * (QuickBooks Online, Xero, NetSuite, generic).
 */

import { normalizeDateStr, parseCurrencyNumber, round2 } from './utils.mjs';

export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\r') {
      // ignore CR
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

function findCol(headers, patterns) {
  const lower = headers.map((h) => h.toLowerCase().trim());
  for (const pat of patterns) {
    const idx = lower.findIndex((h) => pat.test(h));
    if (idx !== -1) return idx;
  }
  return -1;
}

export function extractCheckNumber(explicit, desc, ref) {
  const cleaned = (explicit || '').replace(/[^0-9]/g, '');
  if (cleaned.length >= 3 && cleaned.length <= 8) return cleaned;
  const combined = `${desc || ''} ${ref || ''}`;
  const m = combined.match(/(?:check|chk|ck)\s*#?\s*0*([0-9]{3,8})\b/i);
  return m ? m[1] : '';
}

export function parseBankCsv(text) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    return { lines: [], detectedEndingBalance: undefined, detectedEndDate: undefined };
  }

  const headers = rows[0];
  const idIdx = findCol(headers, [/^id$/, /^line\s*id$/, /^bank\s*id$/]);
  const dateIdx = findCol(headers, [
    /^posting\s*date/,
    /^post\s*date/,
    /^trans(?:action)?\s*date/,
    /^date$/,
    /date/,
  ]);
  const descIdx = findCol(headers, [
    /^description$/,
    /^memo$/,
    /^payee$/,
    /^details?$/,
    /^name$/,
    /desc|memo|narr|merchant/,
  ]);
  const refIdx = findCol(headers, [
    /^ref(?:erence)?/,
    /^trace/,
    /^trans.*id/,
    /^type$/,
  ]);
  const chkIdx = findCol(headers, [/^check/, /^chk/, /^cheque/, /check\s*(no|num|#)/]);
  const amtIdx = findCol(headers, [/^amount$/, /^net\s*amount/, /amount/]);
  const debitIdx = findCol(headers, [/^debit/, /^withdrawal/, /^outflow/, /^payment/]);
  const creditIdx = findCol(headers, [/^credit/, /^deposit/, /^inflow/, /^receipt/]);
  const balIdx = findCol(headers, [/^running\s*balance/, /^balance/, /^ending\s*balance/]);
  const srcIdx = findCol(headers, [/^source$/, /^bank$/]);

  const lines = [];
  let maxDate = '';
  let endingBal;

  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    const date = normalizeDateStr(dateIdx >= 0 ? r[dateIdx] : r[0] || '');
    const description = (descIdx >= 0 ? r[descIdx] : r[1] || 'Bank Transaction').trim();
    const reference = (refIdx >= 0 ? r[refIdx] : '').trim();
    const explicitChk = chkIdx >= 0 ? r[chkIdx] : '';

    let amount = 0;
    if (amtIdx >= 0 && r[amtIdx] !== undefined && r[amtIdx].trim() !== '') {
      amount = parseCurrencyNumber(r[amtIdx]);
    } else if (debitIdx >= 0 || creditIdx >= 0) {
      const credit = creditIdx >= 0 ? Math.abs(parseCurrencyNumber(r[creditIdx])) : 0;
      const debit = debitIdx >= 0 ? Math.abs(parseCurrencyNumber(r[debitIdx])) : 0;
      amount = round2(credit - debit);
    }

    if (Math.abs(amount) < 0.0001 && !description) continue;
    const balance =
      balIdx >= 0 && r[balIdx] && r[balIdx].trim() ? parseCurrencyNumber(r[balIdx]) : undefined;

    if (date >= maxDate) {
      maxDate = date;
      if (balance !== undefined) endingBal = round2(balance);
    }

    const explicitId = idIdx >= 0 && r[idIdx] ? r[idIdx].trim() : '';
    lines.push({
      id: explicitId || `BNK-${String(i).padStart(4, '0')}`,
      date,
      description: description || 'Bank Activity',
      reference: reference || `BNK-REF-${i}`,
      checkNumber: extractCheckNumber(explicitChk, description, reference),
      amount: round2(amount),
      balance,
      source: srcIdx >= 0 && r[srcIdx] ? r[srcIdx].trim() : 'CSV Import',
    });
  }

  return {
    lines,
    detectedEndingBalance: endingBal,
    detectedEndDate: maxDate || undefined,
  };
}

export function parseGlCsv(text) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    return { lines: [], detectedEndingBalance: undefined, detectedEndDate: undefined };
  }

  const headers = rows[0];
  const idIdx = findCol(headers, [/^id$/, /^line\s*id$/, /^gl\s*id$/]);
  const dateIdx = findCol(headers, [
    /^trans(?:action)?\s*date/,
    /^post(?:ing)?\s*date/,
    /^date$/,
    /date/,
  ]);
  const descIdx = findCol(headers, [
    /^memo/,
    /^description$/,
    /^line\s*desc/,
    /^details?$/,
    /desc|memo|narr/,
  ]);
  const cpIdx = findCol(headers, [
    /^name$/,
    /^vendor/,
    /^customer/,
    /^payee/,
    /^entity/,
    /^counterparty/,
  ]);
  const refIdx = findCol(headers, [
    /^num$/,
    /^doc(?:ument)?\s*(no|num|#)?/,
    /^ref(?:erence)?/,
    /^voucher/,
    /^journal/,
    /^trans.*id/,
  ]);
  const chkIdx = findCol(headers, [/^check/, /^chk/, /check\s*(no|num|#)/]);
  const acctIdx = findCol(headers, [/^account/, /^gl\s*account/, /^split/]);
  const amtIdx = findCol(headers, [/^amount$/, /^net\s*amount/, /^signed\s*amount/]);
  // In Cash GL account: Debit = Cash Increase (+), Credit = Cash Decrease (-)
  const debitIdx = findCol(headers, [/^debit/, /^cash\s*in/, /^receipt/, /^deposit/]);
  const creditIdx = findCol(headers, [/^credit/, /^cash\s*out/, /^payment/, /^disbursement/]);
  const balIdx = findCol(headers, [/^running\s*balance/, /^balance/, /^ending\s*balance/]);

  const lines = [];
  let maxDate = '';
  let endingBal;

  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    const date = normalizeDateStr(dateIdx >= 0 ? r[dateIdx] : r[0] || '');
    const counterparty = (cpIdx >= 0 ? r[cpIdx] : '').trim();
    const description = (
      descIdx >= 0 ? r[descIdx] : counterparty || r[1] || 'GL Cash Entry'
    ).trim();
    const reference = (refIdx >= 0 ? r[refIdx] : `GL-${i}`).trim();
    const explicitChk = chkIdx >= 0 ? r[chkIdx] : '';
    const glAccount = (acctIdx >= 0 ? r[acctIdx] : '1010 Cash - Operating').trim();

    let amount = 0;
    if (debitIdx >= 0 || creditIdx >= 0) {
      const dr = debitIdx >= 0 ? Math.abs(parseCurrencyNumber(r[debitIdx])) : 0;
      const cr = creditIdx >= 0 ? Math.abs(parseCurrencyNumber(r[creditIdx])) : 0;
      if (dr !== 0 || cr !== 0) {
        amount = round2(dr - cr);
      } else if (amtIdx >= 0) {
        amount = parseCurrencyNumber(r[amtIdx]);
      }
    } else if (amtIdx >= 0) {
      amount = parseCurrencyNumber(r[amtIdx]);
    }

    if (Math.abs(amount) < 0.0001 && !description) continue;
    const balance =
      balIdx >= 0 && r[balIdx] && r[balIdx].trim() ? parseCurrencyNumber(r[balIdx]) : undefined;

    if (date >= maxDate) {
      maxDate = date;
      if (balance !== undefined) endingBal = round2(balance);
    }

    const explicitId = idIdx >= 0 && r[idIdx] ? r[idIdx].trim() : '';
    lines.push({
      id: explicitId || `GL-${String(i).padStart(4, '0')}`,
      date,
      description: description || counterparty || 'GL Cash Entry',
      reference: reference || `GL-REF-${i}`,
      checkNumber: extractCheckNumber(explicitChk, `${description} ${reference}`, reference),
      glAccount: glAccount || '1010 Cash - Operating',
      counterparty: counterparty || description.split('—')[0].trim(),
      amount: round2(amount),
      balance,
    });
  }

  return {
    lines,
    detectedEndingBalance: endingBal,
    detectedEndDate: maxDate || undefined,
  };
}
