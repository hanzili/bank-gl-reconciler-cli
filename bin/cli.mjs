#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAdjustingJeCsv,
  buildAdjustingJeJson,
  formatAdjustingJeMarkdown,
  formatReconcileCsv,
  formatReconcileMarkdown,
  formatTranspositionsCsv,
  formatTranspositionsMarkdown,
  normalizeErpFormat,
  parseBankCsv,
  parseGlCsv,
  round2,
  runBankReconciliation,
  scanTranspositions,
} from '../src/index.mjs';

const VERSION = '1.0.0';

function printHelp() {
  console.log(`bank-gl-reconciler v${VERSION}
Zero-dependency, 100% offline Node.js CLI for automated 3-pass Bank-to-GL cash reconciliation
(Exact, Clearing-Lag Window, Many-to-One Stripe/Shopify subset-sum payouts), Divisible-by-9
transposition & decimal slide-error diagnostics, $0.00 GAAP Adjusted Bank vs. Adjusted Book proof,
stale/escheatment check aging (>90d / >=180d), and balanced QBO/Xero/NetSuite adjusting JEs.

USAGE:
  bank-gl-reconciler <command> <bank.csv> <gl.csv> [options]

COMMANDS:
  reconcile <bank.csv> <gl.csv>      Run 3-pass auto-matcher, transposition scan, stale check aging,
                                     and $0.00 GAAP Adjusted Bank vs. Adjusted Book proof schedule
  je <bank.csv> <gl.csv>             Generate balanced adjusting journal entries (DR === CR to $0.00)
                                     in QBO, Xero, or NetSuite CSV (or Markdown / JSON)
  transposition <bank.csv> <gl.csv>  Dedicated divisible-by-9 transposition & decimal slide-error
                                     scanner across unmatched Bank and GL items

RECONCILE OPTIONS:
  --end-date <YYYY-MM-DD>            Statement close date (default: auto-detected max date)
  --bank-ending <amount>             Ending bank balance (default: auto-detected Running Balance)
  --gl-ending <amount>               Ending unadjusted GL balance (default: auto-detected Running Balance)
  --window-days <n>                  Pass 2 clearing-lag date window in days (default: 5)
  --penny-tolerance <amount>         Allowed rounding variance in dollars (default: 0.00)
  --no-many-to-one                   Disable Pass 3 many-to-one subset-sum batch payout matcher
  --stale-days <n>                   Stale check warning threshold in days (default: 90)
  --escheat-days <n>                 Escheatment risk threshold in days (default: 180)
  --cash-account <name>              Cash GL account label (default: "1010 Cash - Operating")
  --entity <name>                    Entity / subsidiary name (default: "Meridian Precision Logistics Inc.")
  --format <markdown|json|csv>       Output format (default: "markdown")
  --fail-on-variance                 Exit with code 2 if Adjusted Bank !== Adjusted Book (CI gate)

JE OPTIONS:
  --erp <qbo|xero|netsuite>          Target ERP CSV format (default: "qbo")
  --format <csv|markdown|json>       Output format (default: "csv")
  --entity <name>                    Entity / subsidiary name (default: "Meridian Precision Logistics Inc.")
  --cash-account <name>              Cash GL account label (default: "1010 Cash - Operating")
  --end-date <YYYY-MM-DD>            Statement close date (default: auto-detected)
  --window-days <n>                  Pass 2 clearing-lag window in days (default: 5)
  --penny-tolerance <amount>         Penny tolerance in dollars (default: 0.00)
  --no-many-to-one                   Disable Pass 3 batch payout matcher

TRANSPOSITION OPTIONS:
  --window-days <n>                  Date proximity window in days (default: 5)
  --penny-tolerance <amount>         Penny tolerance for pre-scan matching (default: 0.00)
  --no-many-to-one                   Disable Pass 3 pre-scan matching
  --skip-matching                    Scan all input rows directly without running 3-pass matching first
  --format <markdown|json|csv>       Output format (default: "markdown")
  --fail-on-findings                 Exit with code 2 if any transposition/slide candidate is found

COMMON OPTIONS:
  -o, --output <path>                Write output to file instead of stdout
  -h, --help                         Show help
  -v, --version                      Show version

EXAMPLES:
  bank-gl-reconciler reconcile samples/bank.csv samples/gl.csv
  bank-gl-reconciler reconcile samples/bank.csv samples/gl.csv --window-days 5 --format json --fail-on-variance
  bank-gl-reconciler je samples/bank.csv samples/gl.csv --erp qbo
  bank-gl-reconciler je samples/bank.csv samples/gl.csv --erp netsuite --entity "Meridian Precision Logistics Inc." -o out/ns_aje.csv
  bank-gl-reconciler transposition samples/bank.csv samples/gl.csv --format markdown`);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  const booleanKeys = new Set([
    'help',
    'version',
    'many-to-one',
    'no-many-to-one',
    'fail-on-variance',
    'fail-on-findings',
    'skip-matching',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
    } else if (token === '-v' || token === '--version') {
      flags.version = true;
    } else if (token === '-o' || token === '--output') {
      flags.output = argv[++i];
    } else if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (booleanKeys.has(key)) {
          if (
            next !== undefined &&
            ['true', 'false', '1', '0', 'yes', 'no'].includes(next.toLowerCase())
          ) {
            flags[key] = ['true', '1', 'yes'].includes(next.toLowerCase());
            i += 1;
          } else {
            flags[key] = true;
          }
        } else if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function parseNumberFlag(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  const n = Number(cleaned);
  if (!Number.isFinite(n)) {
    throw new RangeError(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return n;
}

function parseIntFlag(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new RangeError(`Invalid non-negative integer for --${name}: "${raw}"`);
  }
  return n;
}

function resolveManyToOne(flags) {
  if (flags['no-many-to-one']) return false;
  if (flags['many-to-one'] !== undefined) {
    return Boolean(flags['many-to-one']);
  }
  return true;
}

function readCsvFile(filePath, label) {
  if (!filePath) {
    throw new Error(`Missing required <${label}> CSV path.`);
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found (${label}): ${filePath}`);
  }
  return fs.readFileSync(resolved, 'utf8');
}

function writeOutput(text, outputPath) {
  if (outputPath) {
    const resolved = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, text, 'utf8');
  } else {
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  }
}

function loadAndRun(bankPath, glPath, flags) {
  const bankParsed = parseBankCsv(readCsvFile(bankPath, 'bank.csv'));
  const glParsed = parseGlCsv(readCsvFile(glPath, 'gl.csv'));

  if (bankParsed.lines.length === 0) {
    throw new Error(`No valid transaction rows parsed from bank CSV: ${bankPath}`);
  }
  if (glParsed.lines.length === 0) {
    throw new Error(`No valid transaction rows parsed from GL CSV: ${glPath}`);
  }

  const maxDetectedDate =
    [bankParsed.detectedEndDate, glParsed.detectedEndDate]
      .filter(Boolean)
      .sort()
      .at(-1) || new Date().toISOString().slice(0, 10);

  const bankSumFallback = round2(bankParsed.lines.reduce((s, l) => s + l.amount, 0));
  const glSumFallback = round2(glParsed.lines.reduce((s, l) => s + l.amount, 0));

  const endingBankBalance = parseNumberFlag(
    flags['bank-ending'],
    'bank-ending',
    bankParsed.detectedEndingBalance ?? bankSumFallback,
  );
  const endingGlBalance = parseNumberFlag(
    flags['gl-ending'],
    'gl-ending',
    glParsed.detectedEndingBalance ?? glSumFallback,
  );

  const config = {
    statementEndDate: flags['end-date'] || maxDetectedDate,
    endingBankBalance,
    endingGlBalance,
    dateWindowDays: parseIntFlag(flags['window-days'], 'window-days', 5),
    pennyTolerance: parseNumberFlag(flags['penny-tolerance'], 'penny-tolerance', 0.0),
    enableManyToOne: resolveManyToOne(flags),
    staleCheckDays: parseIntFlag(flags['stale-days'], 'stale-days', 90),
    escheatCheckDays: parseIntFlag(flags['escheat-days'], 'escheat-days', 180),
    cashAccountName: flags['cash-account'] || '1010 Cash - Operating',
  };

  const result = runBankReconciliation(bankParsed.lines, glParsed.lines, config);
  return { bankParsed, glParsed, config, result };
}

function main() {
  const { flags, positionals } = parseFlags(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }

  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const command = positionals[0].toLowerCase();
  const bankPath = positionals[1];
  const glPath = positionals[2];
  const entityName = flags.entity || 'Meridian Precision Logistics Inc.';

  if (command === 'reconcile') {
    const { result } = loadAndRun(bankPath, glPath, flags);
    const format = String(flags.format || 'markdown').toLowerCase();
    let output;
    if (format === 'markdown' || format === 'md') {
      output = formatReconcileMarkdown(result, { entityName });
    } else if (format === 'json') {
      output = `${JSON.stringify({ entityName, ...result }, null, 2)}\n`;
    } else if (format === 'csv') {
      output = formatReconcileCsv(result);
    } else {
      throw new RangeError(`Unsupported format "${format}". Expected markdown, json, or csv.`);
    }

    writeOutput(output, flags.output);

    if (flags['fail-on-variance'] && !result.proof.isReconciled) {
      process.stderr.write(
        `Variance gate failed: Adjusted Bank (${result.proof.adjustedBankBalance.toFixed(
          2,
        )}) !== Adjusted Book (${result.proof.adjustedBookBalance.toFixed(
          2,
        )}), variance = ${result.proof.reconciledVariance.toFixed(2)}\n`,
      );
      process.exitCode = 2;
    }
    return;
  }

  if (command === 'je') {
    const { result } = loadAndRun(bankPath, glPath, flags);
    const erpFormat = normalizeErpFormat(flags.erp || 'qbo');
    const format = String(flags.format || 'csv').toLowerCase();

    let output;
    if (format === 'csv') {
      output = buildAdjustingJeCsv(result, erpFormat, entityName);
    } else if (format === 'markdown' || format === 'md') {
      output = formatAdjustingJeMarkdown(result, erpFormat, entityName);
    } else if (format === 'json') {
      output = `${JSON.stringify(buildAdjustingJeJson(result, erpFormat, entityName), null, 2)}\n`;
    } else {
      throw new RangeError(`Unsupported format "${format}". Expected csv, markdown, or json.`);
    }

    writeOutput(output, flags.output);
    return;
  }

  if (command === 'transposition') {
    let scanResult;
    let unmatchedBankCount;
    let unmatchedGlCount;

    if (flags['skip-matching']) {
      const bankParsed = parseBankCsv(readCsvFile(bankPath, 'bank.csv'));
      const glParsed = parseGlCsv(readCsvFile(glPath, 'gl.csv'));
      unmatchedBankCount = bankParsed.lines.length;
      unmatchedGlCount = glParsed.lines.length;
      scanResult = scanTranspositions(bankParsed.lines, glParsed.lines, {
        dateWindowDays: parseIntFlag(flags['window-days'], 'window-days', 5),
      });
    } else {
      const { result } = loadAndRun(bankPath, glPath, flags);
      unmatchedBankCount = result.unmatchedBank.length;
      unmatchedGlCount = result.unmatchedGl.length;
      scanResult = { transpositions: result.transpositions };
    }

    const format = String(flags.format || 'markdown').toLowerCase();
    let output;
    if (format === 'markdown' || format === 'md') {
      output = formatTranspositionsMarkdown(scanResult, {
        unmatchedBankCount,
        unmatchedGlCount,
      });
    } else if (format === 'json') {
      output = `${JSON.stringify(
        {
          unmatchedBankCount,
          unmatchedGlCount,
          findingCount: scanResult.transpositions.length,
          transpositions: scanResult.transpositions,
        },
        null,
        2,
      )}\n`;
    } else if (format === 'csv') {
      output = formatTranspositionsCsv(scanResult);
    } else {
      throw new RangeError(`Unsupported format "${format}". Expected markdown, json, or csv.`);
    }

    writeOutput(output, flags.output);

    if (flags['fail-on-findings'] && scanResult.transpositions.length > 0) {
      process.stderr.write(
        `Transposition gate failed: ${scanResult.transpositions.length} divisible-by-9 candidate(s) found.\n`,
      );
      process.exitCode = 2;
    }
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
