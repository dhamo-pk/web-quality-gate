/**
 * Findings and reporting.
 *
 * A finding is structured data, never a printed string. The same array feeds
 * the terminal table, the JSON artefact CI reads, and the waiver matcher -
 * none of which a probe should have to know about.
 *
 * Severity contract:
 *   fail - a visitor sees something broken. Blocks. No judgement call.
 *   warn - measured and outside budget, but may be an accepted trade-off.
 *          Blocks only under --strict.
 *   info - context for a human. Never blocks.
 */
export const FAIL = 'fail';
export const WARN = 'warn';
export const INFO = 'info';

/**
 * @param {object} f
 * @param {string} f.probe    probe name, e.g. 'overflow'
 * @param {string} f.id       stable slug for this KIND of defect, so a waiver
 *                            can name it without pinning a message string
 * @param {string} f.title    one line, what is wrong
 * @param {string} [f.detail] the measurement, with units. This is the payload:
 *                            "needs 402px inside 332px" is actionable,
 *                            "element overflows" is not.
 * @param {string} [f.fix]    the known remedy, when there is one
 */
export const finding = (f) => ({
  severity: f.severity ?? FAIL,
  probe: f.probe,
  id: f.id,
  title: f.title,
  detail: f.detail ?? '',
  fix: f.fix ?? '',
  route: f.route ?? null,
  locale: f.locale ?? null,
  viewport: f.viewport ?? null,
  engine: f.engine ?? null,
  selector: f.selector ?? null,
});

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m',
  cyan: '\x1b[36m', grey: '\x1b[90m',
};
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `${C[code]}${s}${C.reset}` : String(s));

const BADGE = {
  fail: () => c('red', 'FAIL'),
  warn: () => c('yellow', 'WARN'),
  info: () => c('grey', 'INFO'),
};

/** Where a finding was measured, as a compact suffix. */
function context(f) {
  const bits = [f.route, f.locale ? `[${f.locale}]` : null, f.viewport, f.engine]
    .filter(Boolean);
  return bits.length ? c('grey', bits.join(' ')) : '';
}

export function printReport(findings, { waived = [], durationMs = 0, strict = false, verbose = false } = {}) {
  /*
    INFO is context, not a finding, and it is hidden unless asked for.

    The perf probe emits one measurement line per page so runs can be compared
    over time. On a fifteen-route site that is fifteen lines of numbers above
    the actual defects, which buries them. They stay in the JSON artefact
    either way, so nothing is lost - only the terminal is quieter.
  */
  const shown = verbose ? findings : findings.filter((f) => f.severity !== INFO);
  const hiddenInfo = findings.length - shown.length;

  const byProbe = new Map();
  for (const f of shown) {
    if (!byProbe.has(f.probe)) byProbe.set(f.probe, []);
    byProbe.get(f.probe).push(f);
  }

  console.log('');
  if (!shown.length) {
    console.log(`  ${c('green', 'PASS')}  every probe clean`);
  }

  for (const [probe, list] of [...byProbe.entries()].sort()) {
    const fails = list.filter((f) => f.severity === FAIL).length;
    const head = fails ? c('red', probe) : c('yellow', probe);
    console.log(`  ${c('bold', head)}  ${c('grey', `${list.length} finding${list.length === 1 ? '' : 's'}`)}`);

    // Collapse identical defects that repeat across viewports/engines: the
    // same overflow at four widths is one bug, and printing it four times
    // buries the other three bugs below it.
    const groups = new Map();
    for (const f of list) {
      const key = `${f.id}|${f.selector}|${f.detail}`;
      if (!groups.has(key)) groups.set(key, { f, where: [] });
      groups.get(key).where.push(f);
    }

    for (const { f, where } of groups.values()) {
      console.log(`    ${BADGE[f.severity]()} ${f.title}`);
      if (f.selector) console.log(`         ${c('cyan', f.selector)}`);
      if (f.detail) console.log(`         ${f.detail}`);
      if (where.length > 1) {
        const spots = where.slice(0, 4).map(context).filter(Boolean);
        const more = where.length > 4 ? c('grey', ` +${where.length - 4} more`) : '';
        console.log(`         ${c('grey', 'seen at')} ${spots.join(c('grey', ', '))}${more}`);
      } else if (context(f)) {
        console.log(`         ${c('grey', 'at')} ${context(f)}`);
      }
      if (f.fix) console.log(`         ${c('grey', '->')} ${f.fix}`);
      console.log('');
    }
  }

  if (waived.length) {
    console.log(`  ${c('grey', `${waived.length} waived`)}`);
    for (const w of waived.slice(0, 10)) {
      console.log(`    ${c('grey', '-')} ${c('grey', `${w.probe}/${w.id}`)} ${c('grey', w.route ?? '')}`);
    }
    console.log('');
  }

  if (hiddenInfo) {
    console.log(`  ${c('grey', `${hiddenInfo} measurement line${hiddenInfo === 1 ? '' : 's'} hidden - pass --verbose to show`)}\n`);
  }

  const fails = findings.filter((f) => f.severity === FAIL).length;
  const warns = findings.filter((f) => f.severity === WARN).length;
  const secs = (durationMs / 1000).toFixed(1);
  const verdict = fails || (strict && warns)
    ? c('red', `${fails} failing${warns ? `, ${warns} warning` : ''}`)
    : warns
      ? c('yellow', `0 failing, ${warns} warning`)
      : c('green', 'all clear');
  console.log(`  ${verdict} ${c('grey', `in ${secs}s`)}\n`);

  return fails > 0 || (strict && warns > 0);
}
