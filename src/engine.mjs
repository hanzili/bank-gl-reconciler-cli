/**
 * BankRecSheet Reconciliation Engine (Node.js ESM exact-math parity).
 *
 * Implements:
 * - Pass 1: Exact 1-to-1 Match (same signed amount within penny tol & exact date/check/ref)
 * - Pass 2: Clearing-Lag Date-Window & Check # 1-to-1 Match
 * - Pass 3: Many-to-One Bounded Subset-Sum Batch Deposit Matcher (2..5 GL receipts = 1 bank payout)
 * - Pass 4: Divisible-by-9 Transposition & Decimal Slide Error Diagnostic Scanner
 * - Stale Check Aging (>90d stale / >=180d escheatment risk / >=60d watch)
 * - $0.00 GAAP Proof Schedule (Adjusted Bank Balance vs. Adjusted Book Balance)
 * - Balanced Adjusting Journal Entries (DR === CR to $0.00)
 */

import { diffDays, formatCurrency, round2 } from './utils.mjs';

export const EMPTY_OVERRIDES = Object.freeze({
  manualMatches: [],
  forceUnmatchedBankIds: [],
  forceUnmatchedGlIds: [],
  bankClassOverrides: {},
  glClassOverrides: {},
  jeOffsetOverrides: {},
});

export const DEFAULT_CONFIG = Object.freeze({
  statementEndDate: '2026-11-30',
  endingBankBalance: 0,
  endingGlBalance: 0,
  dateWindowDays: 5,
  pennyTolerance: 0.0,
  enableManyToOne: true,
  staleCheckDays: 90,
  escheatCheckDays: 180,
  cashAccountCode: '1010',
  cashAccountName: '1010 Cash - Operating',
});

const STOP_WORDS = new Set([
  'ach',
  'credit',
  'debit',
  'check',
  'paid',
  'inv',
  'inc',
  'llc',
  'corp',
]);

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOP_WORDS.has(t)),
  );
}

function textOverlapScore(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let hits = 0;
  for (const t of ta) {
    if (tb.has(t)) hits += 1;
  }
  return hits / Math.max(ta.size, tb.size);
}

function amountsClose(a, b, tol) {
  return Math.abs(round2(a - b)) <= tol + 0.0001;
}

export function isDecimalSlidePair(a, b) {
  const absA = Math.abs(round2(a));
  const absB = Math.abs(round2(b));
  if (absA < 0.01 || absB < 0.01) return false;
  return (
    Math.abs(round2(absA * 10 - absB)) <= 0.01 ||
    Math.abs(round2(absB * 10 - absA)) <= 0.01 ||
    Math.abs(round2(absA * 100 - absB)) <= 0.01 ||
    Math.abs(round2(absB * 100 - absA)) <= 0.01
  );
}

export function detectTransposedDigits(a, b) {
  const absA = Math.abs(round2(a));
  const absB = Math.abs(round2(b));
  if (isDecimalSlidePair(absA, absB)) {
    const ratio = absA > absB ? Math.round(absA / absB) : Math.round(absB / absA);
    return `Decimal slide error (${ratio}x shift: ${formatCurrency(absA)} ↔ ${formatCurrency(absB)})`;
  }
  const sa = absA.toFixed(2).replace('.', '');
  const sb = absB.toFixed(2).replace('.', '');
  if (sa.length === sb.length) {
    for (let i = 0; i < sa.length - 1; i += 1) {
      if (sa[i] !== sb[i] && sa[i] === sb[i + 1] && sa[i + 1] === sb[i]) {
        return `Digits '${sa[i]}${sa[i + 1]}' ↔ '${sb[i]}${sb[i + 1]}' transposed`;
      }
    }
  }
  return 'Difference divisible by 9 (classic digit transposition/slide pattern)';
}

/**
 * Bounded subset-sum search for Pass 3 Many-to-One matching (2 to 5 GL lines summing to 1 bank line).
 */
function findSubsetMatch(targetCents, candidates, tolCents, maxSubsetSize = 5) {
  if (candidates.length < 2) return null;
  const pool = candidates.slice(0, 18);

  for (let targetSize = 2; targetSize <= Math.min(maxSubsetSize, pool.length); targetSize += 1) {
    const picked = [];
    let found = null;

    const dfs = (startIdx, remainingCount, currentSum) => {
      if (found) return;
      if (remainingCount === 0) {
        if (Math.abs(currentSum - targetCents) <= tolCents) {
          found = [...picked];
        }
        return;
      }
      if (pool.length - startIdx < remainingCount) return;

      for (let i = startIdx; i < pool.length; i += 1) {
        picked.push(pool[i].line);
        dfs(i + 1, remainingCount - 1, currentSum + pool[i].cents);
        picked.pop();
        if (found) return;
      }
    };

    dfs(0, targetSize, 0);
    if (found) return found;
  }

  return null;
}

export function autoClassifyBankLine(line) {
  const txt = `${line.description} ${line.reference}`.toLowerCase();
  if (/prior\s*period|prior\s*month|prev(?:ious)?\s*month/.test(txt)) {
    return {
      classification: 'PRIOR_PERIOD_CLEARED',
      reason: 'Prior-period outstanding check cleared in current bank statement (already in beginning GL)',
    };
  }
  if (/\bnsf\b|insufficient|returned\s*(?:check|item|ach)|chargeback|bounced/.test(txt)) {
    return {
      classification: 'NSF_RETURN',
      reason: 'NSF / returned customer check charged back by bank — requires DR Accounts Receivable / CR Cash',
    };
  }
  if (/interest|dividend|yield|sweep\s*int/.test(txt) && line.amount > 0) {
    return {
      classification: 'INTEREST_CREDIT',
      reason: 'Bank interest credit memo not yet recorded in GL — requires DR Cash / CR Interest Income',
    };
  }
  if (/fee|wire\s*fee|service\s*charge|maintenance\s*charge|bank\s*charge|analysis\s*charge/.test(txt) && line.amount < 0) {
    return {
      classification: 'BANK_FEE',
      reason: 'Unrecorded bank wire or service fee — requires DR Bank Service Fees / CR Cash',
    };
  }
  if (line.amount > 0) {
    return {
      classification: 'UNRECORDED_DEPOSIT',
      reason: 'Bank credit/deposit not found in GL — review for unrecorded customer receipt or credit memo',
    };
  }
  return {
    classification: 'UNRECORDED_WITHDRAWAL',
    reason: 'Bank debit/withdrawal not found in GL — review for unrecorded ACH, fee, or prior-period check',
  };
}

function bankClassBookEffect(cls, amount) {
  switch (cls) {
    case 'INTEREST_CREDIT':
    case 'UNRECORDED_DEPOSIT':
    case 'BANK_FEE':
    case 'NSF_RETURN':
    case 'UNRECORDED_WITHDRAWAL':
      return round2(amount);
    case 'PRIOR_PERIOD_CLEARED':
    case 'BANK_ERROR':
    case 'TRANSPOSITION_BANK_SIDE':
    case 'UNCLASSIFIED':
    default:
      return 0;
  }
}

function bankClassBankErrorEffect(cls, amount) {
  if (cls === 'BANK_ERROR') return round2(-amount);
  return 0;
}

function getDefaultOffsetAccount(category) {
  switch (category) {
    case 'INTEREST_CREDIT':
      return '4910 Interest Income';
    case 'BANK_FEE':
      return '6420 Bank Service & Wire Fees';
    case 'NSF_RETURN':
      return '1200 Accounts Receivable';
    case 'TRANSPOSITION_CORRECTION':
      return '6510 Professional & Legal Fees';
    case 'UNRECORDED_CASH':
      return '1290 Cash Clearing / Suspense';
    case 'BOOK_VOID':
      return '2000 Accounts Payable';
    default:
      return '1290 Cash Clearing / Suspense';
  }
}

/**
 * Dedicated Divisible-by-9 Transposition & Decimal Slide Error Scanner.
 * Scans unmatched bank lines against unmatched GL lines for digit transpositions
 * and 10x/100x decimal slide errors where |bank - gl| in cents is divisible by 9.
 */
export function scanTranspositions(unmatchedBankLines, unmatchedGlLines, options = {}) {
  const dateWindowDays = options.dateWindowDays ?? 5;
  const maxRelativeVariance = options.maxRelativeVariance ?? 0.25;
  const transpositions = [];
  const transBankMap = new Map();
  const transGlMap = new Map();

  for (const bank of unmatchedBankLines) {
    for (const gl of unmatchedGlLines) {
      if (transBankMap.has(bank.id) || transGlMap.has(gl.id)) continue;
      if (Math.sign(bank.amount) !== Math.sign(gl.amount)) continue;

      const deltaDays = Math.abs(diffDays(gl.date, bank.date));
      const sameCheck = Boolean(bank.checkNumber) && bank.checkNumber === gl.checkNumber;
      const sameRef =
        Boolean(bank.reference) &&
        bank.reference.toLowerCase() === (gl.reference || '').toLowerCase();
      const overlap = textOverlapScore(
        bank.description,
        `${gl.description || ''} ${gl.counterparty || ''}`,
      );

      if (
        !sameCheck &&
        !sameRef &&
        (deltaDays > Math.max(dateWindowDays, 7) || overlap < 0.25)
      ) {
        continue;
      }

      const diff = round2(bank.amount - gl.amount);
      const absDiff = Math.abs(diff);
      const absCents = Math.round(absDiff * 100);
      if (absCents === 0) continue;

      const divisibleBy9 = absCents % 9 === 0;
      const slideError = isDecimalSlidePair(bank.amount, gl.amount);
      const withinRelativeBound =
        absDiff / Math.max(Math.abs(bank.amount), 1) <= maxRelativeVariance;

      if (divisibleBy9 && (withinRelativeBound || slideError)) {
        const tid = `TRN-${String(transpositions.length + 1).padStart(2, '0')}`;
        transBankMap.set(bank.id, tid);
        transGlMap.set(gl.id, tid);
        const digitNote = detectTransposedDigits(bank.amount, gl.amount);
        const errorType = slideError
          ? 'SLIDE_ERROR'
          : digitNote.startsWith('Digits ')
            ? 'TRANSPOSITION'
            : 'DIVISIBLE_BY_9';

        transpositions.push({
          id: tid,
          errorType,
          bankLine: bank,
          glLine: gl,
          difference: diff,
          absDifference: absDiff,
          divisibleBy9: true,
          dateDeltaDays: deltaDays,
          likelyTransposedDigits: digitNote,
          explanation: `${
            sameCheck ? `Check #${bank.checkNumber}` : bank.reference
          } cleared bank at ${formatCurrency(bank.amount)} vs. GL booked ${formatCurrency(
            gl.amount,
          )} (${formatCurrency(absDiff)} variance, divisible by 9). ${digitNote}.`,
          suggestedBookAdjustment: diff,
        });
      }
    }
  }

  return {
    transpositions,
    transBankMap,
    transGlMap,
  };
}

/**
 * Run full 3-Pass Auto-Matching + Divisible-by-9 Transposition Scanner +
 * Stale/Escheatment Check Aging + $0.00 GAAP Proof + Balanced Adjusting JEs.
 */
export function runBankReconciliation(bankLines, glLines, rawConfig = {}, rawOverrides = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...rawConfig,
  };
  const overrides = {
    ...EMPTY_OVERRIDES,
    ...rawOverrides,
    manualMatches: rawOverrides.manualMatches || [],
    forceUnmatchedBankIds: rawOverrides.forceUnmatchedBankIds || [],
    forceUnmatchedGlIds: rawOverrides.forceUnmatchedGlIds || [],
    bankClassOverrides: rawOverrides.bankClassOverrides || {},
    glClassOverrides: rawOverrides.glClassOverrides || {},
    jeOffsetOverrides: rawOverrides.jeOffsetOverrides || {},
  };

  const matchedBankIds = new Set();
  const matchedGlIds = new Set();
  const forceUnmatchedBank = new Set(overrides.forceUnmatchedBankIds);
  const forceUnmatchedGl = new Set(overrides.forceUnmatchedGlIds);
  const matchedGroups = [];

  const bankById = new Map(bankLines.map((b) => [b.id, b]));
  const glById = new Map(glLines.map((g) => [g.id, g]));

  // 0. Apply User Manual Matches first
  for (const mm of overrides.manualMatches) {
    const bList = mm.bankIds
      .map((id) => bankById.get(id))
      .filter((x) => Boolean(x) && !matchedBankIds.has(x.id));
    const gList = mm.glIds
      .map((id) => glById.get(id))
      .filter((x) => Boolean(x) && !matchedGlIds.has(x.id));
    if (bList.length === 0 || gList.length === 0) continue;

    bList.forEach((b) => matchedBankIds.add(b.id));
    gList.forEach((g) => matchedGlIds.add(g.id));

    const bankTotal = round2(bList.reduce((s, x) => s + x.amount, 0));
    const glTotal = round2(gList.reduce((s, x) => s + x.amount, 0));
    const dateDelta = Math.abs(diffDays(gList[0].date, bList[0].date));

    matchedGroups.push({
      id: mm.id,
      method: 'MANUAL_MATCH',
      bankLines: bList,
      glLines: gList,
      bankTotal,
      glTotal,
      variance: round2(bankTotal - glTotal),
      dateDeltaDays: dateDelta,
      confidence: 'MANUAL',
      note: mm.note || 'Manually matched by preparer',
    });
  }

  // PASS 1: Exact 1-to-1 Match (same signed amount within penny tol AND exact date or exact check # or exact ref)
  let groupSeq = 1;
  for (const bank of bankLines) {
    if (matchedBankIds.has(bank.id) || forceUnmatchedBank.has(bank.id)) continue;

    let bestGl = null;
    let bestScore = -1;

    for (const gl of glLines) {
      if (matchedGlIds.has(gl.id) || forceUnmatchedGl.has(gl.id)) continue;
      if (!amountsClose(bank.amount, gl.amount, config.pennyTolerance)) continue;

      const delta = Math.abs(diffDays(gl.date, bank.date));
      const sameCheck = Boolean(bank.checkNumber) && bank.checkNumber === gl.checkNumber;
      const sameRef =
        Boolean(bank.reference) &&
        bank.reference.toLowerCase() === (gl.reference || '').toLowerCase();

      if (delta === 0 || (sameCheck && delta <= 1) || (sameRef && delta <= 1)) {
        const score =
          (delta === 0 ? 10 : 5) +
          (sameCheck ? 15 : 0) +
          (sameRef ? 12 : 0) +
          textOverlapScore(bank.description, `${gl.description || ''} ${gl.counterparty || ''}`) * 8;
        if (score > bestScore) {
          bestScore = score;
          bestGl = gl;
        }
      }
    }

    if (bestGl) {
      matchedBankIds.add(bank.id);
      matchedGlIds.add(bestGl.id);
      const delta = Math.abs(diffDays(bestGl.date, bank.date));
      matchedGroups.push({
        id: `M-${String(groupSeq++).padStart(3, '0')}`,
        method: 'PASS_1_EXACT',
        bankLines: [bank],
        glLines: [bestGl],
        bankTotal: bank.amount,
        glTotal: bestGl.amount,
        variance: round2(bank.amount - bestGl.amount),
        dateDeltaDays: delta,
        confidence: 'HIGH',
        note:
          delta === 0
            ? 'Exact amount & same-day posting match'
            : 'Exact amount & check/reference match',
      });
    }
  }

  // PASS 2: Date-Window & Check Clearing Lag 1-to-1 Match
  for (const bank of bankLines) {
    if (matchedBankIds.has(bank.id) || forceUnmatchedBank.has(bank.id)) continue;

    let bestGl = null;
    let bestScore = -1;

    for (const gl of glLines) {
      if (matchedGlIds.has(gl.id) || forceUnmatchedGl.has(gl.id)) continue;
      if (!amountsClose(bank.amount, gl.amount, config.pennyTolerance)) continue;

      const signedDelta = diffDays(gl.date, bank.date); // positive means bank cleared AFTER GL date
      const absDelta = Math.abs(signedDelta);
      const sameCheck = Boolean(bank.checkNumber) && bank.checkNumber === gl.checkNumber;

      // Allow check-number exact match up to 30 days, otherwise obey dateWindowDays
      const withinWindow = absDelta <= config.dateWindowDays || (sameCheck && absDelta <= 30);
      if (!withinWindow) continue;

      const overlap = textOverlapScore(
        bank.description,
        `${gl.description || ''} ${gl.counterparty || ''}`,
      );
      const sameRef =
        Boolean(bank.reference) &&
        bank.reference.toLowerCase() === (gl.reference || '').toLowerCase();
      const score =
        (sameCheck ? 25 : 0) +
        (sameRef ? 15 : 0) +
        (signedDelta >= 0 ? 5 : 0) +
        Math.max(0, 10 - absDelta) +
        overlap * 10;

      if (score > bestScore) {
        bestScore = score;
        bestGl = gl;
      }
    }

    if (bestGl) {
      matchedBankIds.add(bank.id);
      matchedGlIds.add(bestGl.id);
      const signedDelta = diffDays(bestGl.date, bank.date);
      matchedGroups.push({
        id: `M-${String(groupSeq++).padStart(3, '0')}`,
        method: 'PASS_2_DATE_WINDOW',
        bankLines: [bank],
        glLines: [bestGl],
        bankTotal: bank.amount,
        glTotal: bestGl.amount,
        variance: round2(bank.amount - bestGl.amount),
        dateDeltaDays: Math.abs(signedDelta),
        confidence:
          bestGl.checkNumber && bestGl.checkNumber === bank.checkNumber ? 'HIGH' : 'MEDIUM',
        note: bestGl.checkNumber
          ? `Check #${bestGl.checkNumber} cleared ${Math.abs(signedDelta)}d after issue`
          : `Clearing lag match (${Math.abs(signedDelta)}d window)`,
      });
    }
  }

  // PASS 3: Many-to-One Subset Sum Batch Deposit Matcher (e.g., 1 Stripe/Shopify bank deposit = 2..5 GL receipts)
  if (config.enableManyToOne) {
    const tolCents = Math.round(config.pennyTolerance * 100);
    for (const bank of bankLines) {
      if (matchedBankIds.has(bank.id) || forceUnmatchedBank.has(bank.id)) continue;
      if (bank.amount <= 0) continue;

      const targetCents = Math.round(bank.amount * 100);
      const candidates = glLines
        .filter((gl) => {
          if (matchedGlIds.has(gl.id) || forceUnmatchedGl.has(gl.id)) return false;
          if (gl.amount <= 0 || gl.amount >= bank.amount) return false;
          const lag = diffDays(gl.date, bank.date);
          return lag >= -2 && lag <= Math.max(config.dateWindowDays, 5);
        })
        .sort((a, b) => {
          const sa = textOverlapScore(bank.description, `${a.description || ''} ${a.counterparty || ''}`);
          const sb = textOverlapScore(bank.description, `${b.description || ''} ${b.counterparty || ''}`);
          if (sb !== sa) return sb - sa;
          return Math.abs(diffDays(a.date, bank.date)) - Math.abs(diffDays(b.date, bank.date));
        })
        .map((line) => ({ line, cents: Math.round(line.amount * 100) }));

      const subset = findSubsetMatch(targetCents, candidates, tolCents, 5);
      if (subset && subset.length >= 2) {
        matchedBankIds.add(bank.id);
        subset.forEach((g) => matchedGlIds.add(g.id));
        const glSum = round2(subset.reduce((s, g) => s + g.amount, 0));
        const maxLag = Math.max(...subset.map((g) => Math.abs(diffDays(g.date, bank.date))));

        matchedGroups.push({
          id: `M-${String(groupSeq++).padStart(3, '0')}`,
          method: 'PASS_3_MANY_TO_ONE',
          bankLines: [bank],
          glLines: subset,
          bankTotal: bank.amount,
          glTotal: glSum,
          variance: round2(bank.amount - glSum),
          dateDeltaDays: maxLag,
          confidence: 'HIGH',
          note: `Many-to-One Batch Deposit: ${subset.length} GL receipts summed to 1 bank payout`,
        });
      }
    }
  }

  // Remaining Unmatched Lines
  const remBank = bankLines.filter((b) => !matchedBankIds.has(b.id));
  const remGl = glLines.filter((g) => !matchedGlIds.has(g.id));

  // PASS 4: Transposition & Slide Error (Divisible-by-9) Diagnostic Scanner
  const { transpositions, transBankMap, transGlMap } = scanTranspositions(remBank, remGl, {
    dateWindowDays: config.dateWindowDays,
  });

  // Classify Unmatched Bank Lines
  const unmatchedBank = remBank.map((line) => {
    const linkedTrans = transBankMap.get(line.id);
    const overrideCls = overrides.bankClassOverrides[line.id];
    let classification;
    let autoReason;

    if (overrideCls) {
      classification = overrideCls;
      autoReason = 'Manually classified by preparer';
    } else if (linkedTrans) {
      classification = 'TRANSPOSITION_BANK_SIDE';
      autoReason = 'Linked to GL transposition error (book-side correction applied)';
    } else {
      const auto = autoClassifyBankLine(line);
      classification = auto.classification;
      autoReason = auto.reason;
    }

    return {
      line,
      classification,
      autoReason,
      bookAdjustmentEffect: bankClassBookEffect(classification, line.amount),
      bankErrorEffect: bankClassBankErrorEffect(classification, line.amount),
      linkedTranspositionId: linkedTrans,
    };
  });

  // Classify Unmatched GL Lines + Stale Check Aging
  const escheatDays = config.escheatCheckDays ?? 180;
  const unmatchedGl = remGl.map((line) => {
    const linkedTrans = transGlMap.get(line.id);
    const overrideCls = overrides.glClassOverrides[line.id];
    const daysOutstanding = Math.max(0, diffDays(line.date, config.statementEndDate));

    let classification;
    let autoReason;

    if (overrideCls) {
      classification = overrideCls;
      autoReason = 'Manually classified by preparer';
    } else if (linkedTrans) {
      classification = 'TRANSPOSITION_GL_SIDE';
      autoReason = 'Linked to Bank transposition error (book-side correction applied)';
    } else if (line.amount > 0) {
      classification = 'DEPOSIT_IN_TRANSIT';
      autoReason = 'Cash receipt recorded in GL awaiting bank settlement';
    } else {
      classification = 'OUTSTANDING_CHECK';
      autoReason =
        daysOutstanding >= escheatDays
          ? `Outstanding check aged ${daysOutstanding} days — exceeds ${escheatDays}-day escheatment threshold`
          : daysOutstanding > config.staleCheckDays
            ? `Outstanding check aged ${daysOutstanding} days — exceeds ${config.staleCheckDays}-day stale check threshold`
            : 'Issued check/disbursement not yet presented to bank';
    }

    let staleStatus = 'CURRENT';
    if (classification === 'OUTSTANDING_CHECK') {
      if (daysOutstanding >= escheatDays) staleStatus = 'ESCHEAT_180';
      else if (daysOutstanding > config.staleCheckDays) staleStatus = 'STALE_90';
      else if (daysOutstanding >= 60) staleStatus = 'WATCH_60';
    }

    return {
      line,
      classification,
      autoReason,
      daysOutstanding,
      staleStatus,
      linkedTranspositionId: linkedTrans,
    };
  });

  // Derive Timing & Book Proof Components
  const depositsInTransit = unmatchedGl.filter((g) => g.classification === 'DEPOSIT_IN_TRANSIT');
  const outstandingChecks = unmatchedGl.filter((g) => g.classification === 'OUTSTANDING_CHECK');

  const depositsInTransitTotal = round2(
    depositsInTransit.reduce((s, g) => s + Math.abs(g.line.amount), 0),
  );
  const outstandingChecksTotal = round2(
    outstandingChecks.reduce((s, g) => s + Math.abs(g.line.amount), 0),
  );
  const bankErrorsTotal = round2(unmatchedBank.reduce((s, b) => s + b.bankErrorEffect, 0));

  const adjustedBankBalance = round2(
    config.endingBankBalance +
      depositsInTransitTotal -
      outstandingChecksTotal +
      bankErrorsTotal,
  );

  const interestCreditsTotal = round2(
    unmatchedBank
      .filter((b) => b.classification === 'INTEREST_CREDIT')
      .reduce((s, b) => s + b.line.amount, 0),
  );
  const bankFeesTotal = round2(
    unmatchedBank
      .filter((b) => b.classification === 'BANK_FEE')
      .reduce((s, b) => s + Math.abs(b.line.amount), 0),
  );
  const nsfReturnsTotal = round2(
    unmatchedBank
      .filter((b) => b.classification === 'NSF_RETURN')
      .reduce((s, b) => s + Math.abs(b.line.amount), 0),
  );
  const otherBookAdjFromBank = round2(
    unmatchedBank
      .filter(
        (b) =>
          b.classification === 'UNRECORDED_DEPOSIT' ||
          b.classification === 'UNRECORDED_WITHDRAWAL',
      )
      .reduce((s, b) => s + b.line.amount, 0),
  );
  const bookVoidReversals = round2(
    unmatchedGl
      .filter((g) => g.classification === 'BOOK_VOID_REVERSAL')
      .reduce((s, g) => s - g.line.amount, 0),
  );
  const otherBookAdjTotal = round2(otherBookAdjFromBank + bookVoidReversals);

  const activeTranspositions = transpositions.filter((t) => {
    const bItem = unmatchedBank.find((b) => b.line.id === t.bankLine.id);
    const gItem = unmatchedGl.find((g) => g.line.id === t.glLine.id);
    return (
      bItem?.classification === 'TRANSPOSITION_BANK_SIDE' &&
      gItem?.classification === 'TRANSPOSITION_GL_SIDE'
    );
  });

  const transpositionCorrectionTotal = round2(
    activeTranspositions.reduce((s, t) => s + t.suggestedBookAdjustment, 0),
  );

  const adjustedBookBalance = round2(
    config.endingGlBalance +
      interestCreditsTotal -
      bankFeesTotal -
      nsfReturnsTotal +
      otherBookAdjTotal +
      transpositionCorrectionTotal,
  );

  const reconciledVariance = round2(adjustedBankBalance - adjustedBookBalance);
  const isReconciled = Math.abs(reconciledVariance) < 0.005;

  const proof = {
    endingBankBalance: round2(config.endingBankBalance),
    depositsInTransitTotal,
    depositsInTransitCount: depositsInTransit.length,
    outstandingChecksTotal,
    outstandingChecksCount: outstandingChecks.length,
    bankErrorsTotal,
    adjustedBankBalance,
    endingGlBalance: round2(config.endingGlBalance),
    interestCreditsTotal,
    bankFeesTotal,
    nsfReturnsTotal,
    otherBookAdjTotal,
    transpositionCorrectionTotal,
    adjustedBookBalance,
    reconciledVariance,
    isReconciled,
  };

  // Generate Balanced Adjusting Journal Entries (DR = CR)
  const cashAccount = config.cashAccountName || '1010 Cash - Operating';
  const adjustingEntries = [];
  let jeSeq = 1;

  for (const item of unmatchedBank) {
    if (
      item.classification === 'INTEREST_CREDIT' ||
      item.classification === 'BANK_FEE' ||
      item.classification === 'NSF_RETURN' ||
      item.classification === 'UNRECORDED_DEPOSIT' ||
      item.classification === 'UNRECORDED_WITHDRAWAL'
    ) {
      const cat =
        item.classification === 'INTEREST_CREDIT'
          ? 'INTEREST_CREDIT'
          : item.classification === 'BANK_FEE'
            ? 'BANK_FEE'
            : item.classification === 'NSF_RETURN'
              ? 'NSF_RETURN'
              : 'UNRECORDED_CASH';
      const offsetAcct =
        overrides.jeOffsetOverrides[item.line.id] || getDefaultOffsetAccount(cat);
      const isCashIn = item.line.amount > 0;
      adjustingEntries.push({
        jeNumber: `AJE-${String(jeSeq++).padStart(2, '0')}`,
        date: config.statementEndDate,
        category: cat,
        description: item.line.description,
        reference: item.line.reference,
        counterparty: item.line.description.split('—')[1]?.trim() || 'Bank Adjustment',
        debitAccount: isCashIn ? cashAccount : offsetAcct,
        creditAccount: isCashIn ? offsetAcct : cashAccount,
        amount: round2(Math.abs(item.line.amount)),
        sourceLineId: item.line.id,
      });
    }
  }

  for (const tr of activeTranspositions) {
    const offsetAcct =
      overrides.jeOffsetOverrides[tr.id] ||
      getDefaultOffsetAccount('TRANSPOSITION_CORRECTION');
    const isCashIncrease = tr.suggestedBookAdjustment > 0;
    adjustingEntries.push({
      jeNumber: `AJE-${String(jeSeq++).padStart(2, '0')}`,
      date: config.statementEndDate,
      category: 'TRANSPOSITION_CORRECTION',
      description: `Correct transposition error on ${
        tr.bankLine.checkNumber ? `Check #${tr.bankLine.checkNumber}` : tr.bankLine.reference
      } (Bank ${formatCurrency(tr.bankLine.amount)} vs GL ${formatCurrency(tr.glLine.amount)})`,
      reference: tr.bankLine.reference,
      counterparty: tr.glLine.counterparty || 'Book Error Correction',
      debitAccount: isCashIncrease ? cashAccount : offsetAcct,
      creditAccount: isCashIncrease ? offsetAcct : cashAccount,
      amount: round2(Math.abs(tr.suggestedBookAdjustment)),
      sourceLineId: tr.id,
    });
  }

  for (const gItem of unmatchedGl) {
    if (gItem.classification === 'BOOK_VOID_REVERSAL') {
      const offsetAcct =
        overrides.jeOffsetOverrides[gItem.line.id] || getDefaultOffsetAccount('BOOK_VOID');
      const cashIncrease = gItem.line.amount < 0;
      adjustingEntries.push({
        jeNumber: `AJE-${String(jeSeq++).padStart(2, '0')}`,
        date: config.statementEndDate,
        category: 'BOOK_VOID',
        description: `Void / reverse stale or duplicate GL entry: ${gItem.line.description}`,
        reference: gItem.line.reference,
        counterparty: gItem.line.counterparty,
        debitAccount: cashIncrease ? cashAccount : offsetAcct,
        creditAccount: cashIncrease ? offsetAcct : cashAccount,
        amount: round2(Math.abs(gItem.line.amount)),
        sourceLineId: gItem.line.id,
      });
    }
  }

  const totalJeDebits = round2(adjustingEntries.reduce((s, je) => s + je.amount, 0));
  const totalJeCredits = totalJeDebits;

  const staleChecks = outstandingChecks.filter(
    (c) => c.staleStatus === 'STALE_90' || c.staleStatus === 'ESCHEAT_180',
  );
  const escheatChecks = outstandingChecks.filter((c) => c.staleStatus === 'ESCHEAT_180');

  const matchedBankCount = matchedBankIds.size;
  const matchedGlCount = matchedGlIds.size;
  const totalLines = bankLines.length + glLines.length;
  const matchRatePct =
    totalLines > 0 ? round2(((matchedBankCount + matchedGlCount) / totalLines) * 100) : 0;

  return {
    config,
    matchedGroups,
    unmatchedBank,
    unmatchedGl,
    transpositions: activeTranspositions,
    depositsInTransit,
    outstandingChecks,
    staleChecksCount: staleChecks.length,
    escheatmentRiskCount: escheatChecks.length,
    staleChecksTotal: round2(staleChecks.reduce((s, c) => s + Math.abs(c.line.amount), 0)),
    adjustingEntries,
    totalJeDebits,
    totalJeCredits,
    jeVariance: round2(totalJeDebits - totalJeCredits),
    proof,
    stats: {
      totalBankLines: bankLines.length,
      totalGlLines: glLines.length,
      matchedBankCount,
      matchedGlCount,
      pass1Count: matchedGroups.filter((m) => m.method === 'PASS_1_EXACT').length,
      pass2Count: matchedGroups.filter((m) => m.method === 'PASS_2_DATE_WINDOW').length,
      pass3Count: matchedGroups.filter((m) => m.method === 'PASS_3_MANY_TO_ONE').length,
      manualCount: matchedGroups.filter((m) => m.method === 'MANUAL_MATCH').length,
      matchRatePct,
    },
  };
}
