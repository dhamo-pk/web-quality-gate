/**
 * Config loading, defaults, and waivers.
 *
 * Every threshold in this file is a number that was arrived at by measuring a
 * real defect, not by taste. Where that is the case the comment says what was
 * measured. A project may override any of them in `quality.config.json`, but
 * overriding one should be a deliberate act with a reason, which is why
 * waivers carry a mandatory `reason` string.
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  /** Where the site is served while probing. The runner may start it itself. */
  baseUrl: 'http://localhost:3000',
  /**
   * Command the runner uses to boot the site when no server is already up.
   *
   * Prefer a PRODUCTION server (`npm run build && npm start`) over `npm run
   * dev`. A dev server compiles each route on first request, so the probe
   * matrix pays a compile penalty on every cold route - measured at 119
   * minutes for 180 loads against `next dev`, versus a couple of minutes
   * against a built server. Dev also ships development-only warnings, unminified
   * CSS and no asset optimisation, so perf and asset probes measure a build
   * no visitor ever receives.
   */
  startCommand: 'npm run build && npm start',
  /** Seconds to wait for the server to answer before giving up. A build needs longer. */
  startTimeout: 300,

  /**
   * How many pages to probe concurrently.
   *
   * The matrix is embarrassingly parallel: every combination is an independent
   * page load. Serial execution wastes almost all of the wall clock waiting on
   * the network and the renderer. Kept modest by default because each worker
   * is a real browser context competing for CPU, and an overloaded machine
   * produces noisy timing measurements in the perf probe.
   */
  concurrency: 4,

  /** Routes to probe, relative to baseUrl. '/' must be included explicitly. */
  routes: ['/'],

  /**
   * Locale prefixes to probe each route under. Empty string means "no prefix".
   * Layout defects hide in the LONGEST locale: a nav that fits in English
   * overflowed its bar by 57px in Tamil, because a flex item's default
   * min-width is auto and it refuses to shrink below its content.
   */
  locales: [''],

  /**
   * Viewports, in px. 320 is the narrowest phone still in real use and is
   * where content-driven minimum widths blow out; 390 is the modern iPhone;
   * 768 is the tablet breakpoint where multi-column layouts collapse.
   */
  viewports: [
    { name: 'phone-320', width: 320, height: 780 },
    { name: 'phone-390', width: 390, height: 844 },
    { name: 'tablet-768', width: 768, height: 1024 },
    { name: 'desktop-1440', width: 1440, height: 900 },
  ],

  /** Engines to run browser probes in. WebKit is Safari's engine. */
  engines: ['chromium', 'webkit'],

  /** Colour schemes to probe. A light-only site should set ['light']. */
  colorSchemes: ['light'],

  thresholds: {
    /**
     * Minimum CIE L* step between adjacent full-bleed bands. Below ~3 a large
     * flat edge stops being reliably visible on a dim panel in bright ambient
     * light. Measured case: a band pair at dL* 2.05 read as one continuous
     * expanse; moving it to 4.5 fixed it.
     */
    bandDeltaL: 3.0,
    /** Longest run of identically-coloured adjacent bands before it is "not alternating". */
    bandMaxRun: 2,

    /** WCAG 1.4.3 AA. Large text is >=24px, or >=18.66px when bold. */
    textContrast: 4.5,
    largeTextContrast: 3.0,
    /**
     * WCAG 1.4.11. The BOUNDARY of an interactive control, not its label.
     * Measured case: a border token drawn from the surface ramp landed at
     * 1.02:1 on one band - present in the DOM, invisible on screen.
     */
    controlBorderContrast: 3.0,

    /**
     * WCAG 2.5.5 (AAA) / iOS HIG comfort size, in CSS px. Reported only when
     * `reportComfortSize` is on: held to 44px a normal site produces hundreds
     * of warnings - every nav link and filter pill - which hides the real
     * failures. The AA rule below is what is enforced by default.
     */
    tapTarget: 44,
    /**
     * WCAG 2.5.8 (AA). A target under this size fails only when a circle of
     * this diameter centred on it overlaps a neighbour's - centre to centre,
     * not edge to edge. That is the question that matters: can a thumb land on
     * the wrong control.
     */
    tapTargetSpacing: 24,
    /** Opt in to reporting targets under the AAA comfort size. */
    reportComfortSize: false,

    /**
     * Tolerance when asserting two elements share an edge. 1px absorbs
     * subpixel rounding; anything larger is a visible misalignment. Measured
     * case: stacked stat rows began at x=51/51/104/76 and read as a staircase.
     */
    alignTolerance: 1.0,

    /**
     * Tolerance when asserting the same structural gap across pages. Measured
     * case: the hero-to-content gap had drifted to 80/48/50/40px across the
     * site because pages reached for a density override to fix a different
     * problem.
     */
    rhythmTolerance: 2.0,

    /** Largest acceptable single raster asset, in KB. */
    imageMaxKB: 400,
    /** Cumulative Layout Shift budget. Google's "good" threshold is 0.1. */
    cls: 0.1,
    /** Largest Contentful Paint budget, ms, measured locally (not field data). */
    lcp: 2500,
    /** Total transferred bytes per route, in KB. */
    pageWeightKB: 2000,
  },

  /** Selectors the probes use to find structural elements. */
  selectors: {
    /** Direct children of this are treated as the alternating band run. */
    bandContainer: 'main',
    /** Elements whose stacked children must share a left edge. */
    alignGroup: '[data-wqg-align]',
    /** Elements participating in the cross-page spacing rhythm check. */
    rhythmAnchor: '[data-wqg-rhythm]',
    /** Ignored everywhere: overlays, portals, dev tooling. */
    ignore: ['[data-wqg-ignore]', '[aria-hidden="true"]', 'nextjs-portal'],
  },

  /**
   * Waivers. Each entry silences findings matching ALL of its non-null fields
   * and MUST carry a reason. A waiver without a reason is a config error, not
   * a silent pass: the point is that the next reader can tell an accepted
   * trade-off from a forgotten one.
   *
   *   { probe: 'overflow', route: '/map', reason: 'Third-party embed...' }
   */
  waivers: [],

  /** Probes to skip entirely. Prefer a narrow waiver over disabling a probe. */
  disabled: [],
};

/** Deep-merge user config over defaults. Arrays replace, objects merge. */
function merge(base, over) {
  if (over === undefined) return base;
  if (Array.isArray(base) || Array.isArray(over)) return over ?? base;
  if (base && typeof base === 'object' && over && typeof over === 'object') {
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
    return out;
  }
  return over;
}

export const CONFIG_NAMES = ['quality.config.json', '.wqgrc.json', 'wqg.config.json'];

export async function loadConfig(cwd = process.cwd(), explicitPath = null) {
  let user = {};
  let found = null;
  // An explicit --config wins over discovery, so a project can keep several
  // configs (a fast smoke set, the full matrix) without moving files around.
  const candidates = explicitPath ? [explicitPath] : CONFIG_NAMES;
  for (const name of candidates) {
    const p = path.isAbsolute(name) ? name : path.join(cwd, name);
    if (existsSync(p)) {
      found = p;
      try {
        user = JSON.parse(await readFile(p, 'utf8'));
      } catch (e) {
        throw new Error(`${name} is not valid JSON: ${e.message}`);
      }
      break;
    }
  }
  if (explicitPath && !found) throw new Error(`config not found: ${explicitPath}`);

  const cfg = merge(DEFAULTS, user);
  cfg.__configPath = found;
  cfg.__root = cwd;

  for (const [i, w] of (cfg.waivers ?? []).entries()) {
    if (!w || typeof w.reason !== 'string' || !w.reason.trim()) {
      throw new Error(
        `waivers[${i}] has no reason. Every waiver must say why, so a reader can tell an accepted trade-off from a forgotten one.`,
      );
    }
  }
  return cfg;
}

/** True if a finding is silenced by a waiver. Matching fields must all agree. */
export function isWaived(finding, waivers = []) {
  return waivers.some((w) =>
    ['probe', 'route', 'locale', 'viewport', 'engine', 'id'].every(
      (k) => w[k] === undefined || w[k] === finding[k],
    ) && (w.match === undefined || String(finding.detail ?? '').includes(w.match)),
  );
}
