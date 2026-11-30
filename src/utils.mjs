/**
 * Shared math, date, formatting, and CSV helper utilities.
 * Exact parity with BankRecSheet's client-side reconciliation engine.
 */

export function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function formatCurrency(n) {
  const val = round2(n);
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return val < 0 ? `-$${abs}` : `$${abs}`;
}

export function formatSignedCurrency(n) {
  const val = round2(n);
  if (val > 0) return `+${formatCurrency(val)}`;
  return formatCurrency(val);
}

export function diffDays(dateA, dateB) {
  const a = Date.parse(`${dateA}T00:00:00Z`);
  const b = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
}

export function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function normalizeDateStr(raw) {
  const s = (raw || '').trim();
  if (!s) return new Date().toISOString().slice(0, 10);

  // YYYY-MM-DD or YYYY/MM/DD
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }

  // MM/DD/YYYY or MM-DD-YYYY
  const us = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (us) {
    let yr = us[3];
    if (yr.length === 2) yr = Number(yr) >= 70 ? `19${yr}` : `20${yr}`;
    return `${yr}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  }

  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export function parseCurrencyNumber(raw) {
  if (raw === undefined || raw === null) return 0;
  let s = String(raw).trim();
  if (!s) return 0;
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.endsWith('-')) {
    negative = true;
    s = s.slice(0, -1);
  }
  s = s.replace(/[$,\s]/g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return negative ? -Math.abs(n) : n;
}

export function normalizeErpFormat(raw) {
  const s = String(raw || 'qbo').trim().toLowerCase();
  if (['qbo', 'quickbooks', 'quickbooks-online'].includes(s)) return 'qbo';
  if (['xero'].includes(s)) return 'xero';
  if (['netsuite', 'ns', 'oracle-netsuite'].includes(s)) return 'netsuite';
  throw new RangeError(`Unsupported ERP format "${raw}". Expected one of: qbo, xero, netsuite.`);
}
