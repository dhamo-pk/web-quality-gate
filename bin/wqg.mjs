#!/usr/bin/env node
/**
 * web-quality-gate CLI.
 *
 * Two speeds, because they belong at different points in the workflow:
 *
 *   --fast   static gates only. No browser, no server, well under a second.
 *            This is the pre-COMMIT gate.
 *   (full)   static gates + browser probes across the matrix. Tens of seconds.
 *            This is the pre-PUSH gate.
 *
 * Exit codes: 0 clean, 1 findings, 2 the gate itself could not run (config
 * error, server would not start, engine missing). 2 must never be confused
 * with 0: "the suite could not run" is not "the site is fine".
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig, isWaived } from '../lib/config.mjs';
import { printReport } from '../lib/report.mjs';
import { runBrowserProbes } from '../lib/harness.mjs';
import { ensureServer } from '../lib/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

function parseArgs(argv) {
  const a = { probes: [], fast: false, strict: false, json: null, list: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--fast') a.fast = true;
    else if (v === '--strict') a.strict = true;
    else if (v === '--list') a.list = true;
    else if (v === '--verbose' || v === '-v') a.verbose = true;
    else if (v === '-h' || v === '--help') a.help = true;
    else if (v === '--json') a.json = argv[++i];
    else if (v === '--config' || v === '-c') a.config = argv[++i];
    else if (v.startsWith('--config=')) a.config = v.slice(9);
    else if (v === '--probe' || v === '-p') a.probes.push(...String(argv[++i]).split(','));
    else if (v === '--base') a.baseUrl = argv[++i];
    else if (v.startsWith('--probe=')) a.probes.push(...v.slice(8).split(','));
    else if (v.startsWith('--base=')) a.baseUrl = v.slice(7);
    else if (v.startsWith('--json=')) a.json = v.slice(7);
  }
  return a;
}

const HELP = `
  wqg - web quality gate

  Measured checks for client and marketing sites. Static gates catch the
  patterns that cause defects; browser probes measure the painted result in
  Chromium and WebKit.

  usage
    wqg                     static gates + browser probes  (pre-push)
    wqg --fast              static gates only              (pre-commit)
    wqg -p overflow,bands   run only these probes
    wqg --list              list available probes and gates
    wqg --strict            warnings block too
    wqg --json out.json     also write findings as JSON
    wqg --base URL          override baseUrl for this run
    wqg --config FILE       use a specific config file

  config
    quality.config.json in the project root. See the skill for every option.
`;

async function loadModules(dir) {
  let names = [];
  try {
    names = (await readdir(path.join(ROOT, dir))).filter((f) => f.endsWith('.mjs'));
  } catch {
    return [];
  }
  const mods = [];
  for (const f of names.sort()) {
    const url = pathToFileURL(path.join(ROOT, dir, f)).href;
    const m = (await import(url)).default;
    if (m?.name && typeof m.run === 'function') mods.push(m);
  }
  return mods;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(HELP); process.exit(0); }

  const allGates = await loadModules('gates');
  const allProbes = await loadModules('probes');

  if (args.list) {
    console.log('\n  static gates (--fast)');
    for (const g of allGates) console.log(`    ${g.name.padEnd(18)} ${g.description ?? ''}`);
    console.log('\n  browser probes');
    for (const p of allProbes) console.log(`    ${p.name.padEnd(18)} ${p.description ?? ''}`);
    console.log('');
    process.exit(0);
  }

  let cfg;
  try {
    cfg = await loadConfig(process.cwd(), args.config);
  } catch (e) {
    console.error(`\n  config error: ${e.message}\n`);
    process.exit(2);
  }
  if (args.baseUrl) cfg.baseUrl = args.baseUrl;

  const wanted = (m) =>
    !cfg.disabled.includes(m.name) &&
    (!args.probes.length || args.probes.includes(m.name));

  const gates = allGates.filter(wanted);
  const probes = allProbes.filter(wanted);

  if (!cfg.__configPath) {
    console.error(
      `\n  no quality.config.json found in ${cfg.__root}` +
      `\n  running with defaults: routes ${JSON.stringify(cfg.routes)} against ${cfg.baseUrl}\n`,
    );
  }

  const started = Date.now();
  const raw = [];
  const errors = [];

  // Static gates first: they need no server, and if the source contains a
  // banned pattern there is no point spending 60s in a browser to find out.
  for (const g of gates) {
    try {
      const out = await g.run(cfg);
      if (out?.length) raw.push(...out);
    } catch (e) {
      errors.push(`gate ${g.name} threw: ${e.message}`);
    }
  }

  if (!args.fast && probes.length) {
    let server;
    try {
      server = await ensureServer(cfg, { log: (m) => console.error(`  ${m}`) });
    } catch (e) {
      console.error(`\n  could not start the site: ${e.message}\n`);
      process.exit(2);
    }
    try {
      const res = await runBrowserProbes(cfg, probes);
      raw.push(...res.findings);
      errors.push(...res.errors);
    } finally {
      await server.stop();
    }
  }

  const findings = [];
  const waived = [];
  for (const f of raw) (isWaived(f, cfg.waivers) ? waived : findings).push(f);

  if (errors.length) {
    console.error('');
    for (const e of errors) console.error(`  ! ${e}`);
  }

  const failed = printReport(findings, {
    waived,
    durationMs: Date.now() - started,
    strict: args.strict,
    verbose: args.verbose,
  });

  if (args.json) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(args.json, JSON.stringify({ findings, waived, errors }, null, 2));
  }

  /*
    Distinguish "the site is fine" from "the gate could not check".

    An engine that would not launch means Safari coverage silently vanished; a
    run where no probe executed checked nothing at all. Both produce an empty
    findings array that looks exactly like a clean site, so both must exit 2.
  */
  /*
    A probe that threw repeatedly lost its coverage silently.

    Measured: the contrast probe called a Node-scope import from inside
    page.evaluate, which runs in the browser. It threw ReferenceError on every
    page that had a bordered control - 36 loads - while pages without one still
    reported findings, so the run looked healthy and simply checked less than
    it claimed. Any probe failing on more than a couple of pages is a broken
    gate, not a quiet degradation.
  */
  const throwCounts = new Map();
  for (const e of errors) {
    const m = e.match(/^(\S+) threw on/);
    if (m) throwCounts.set(m[1], (throwCounts.get(m[1]) ?? 0) + 1);
  }
  for (const [probe, n] of throwCounts) {
    if (n > 2) {
      console.error(`  ! probe "${probe}" threw on ${n} pages - its coverage is missing, not clean`);
    }
  }

  const brokenRun =
    errors.some(
      (e) => e.includes('could not launch') || e.includes('no probe executed') || e.includes('unknown engine'),
    ) || [...throwCounts.values()].some((n) => n > 2);
  if (brokenRun) {
    console.error('  the gate could not complete - treat this as a FAILURE, not a pass\n');
    process.exit(2);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n  wqg crashed: ${e.stack}\n`);
  process.exit(2);
});
