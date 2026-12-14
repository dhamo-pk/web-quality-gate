/**
 * Structural spacing rhythm across pages.
 *
 * The same structural gap must measure the same on every page. Measured case:
 * the gap between the page hero and the first content section had drifted into
 * four values - 80px on nine pages, 48px on two, 50px on one and 40px on one.
 * Nobody chose that. Each page had reached for a density override or a padding
 * override to control a SHORT section's overall weight, and shrinking the top
 * was collateral rather than the intent.
 *
 * That class of drift is invisible page by page - every page looks fine on its
 * own - and only shows up when the same measurement is taken across the site.
 * So this probe accumulates and concludes in summarise().
 *
 * It measures two rhythms:
 *   FIRST GAP  - page chrome (hero/header) to the first content band.
 *   BAND GAP   - the vertical padding each content band carries.
 */
import { finding, WARN } from '../lib/report.mjs';

/** viewport -> Map(measure -> {count, where[]}) */
const firstGap = new Map();
const bandPad = new Map();

const bump = (store, viewport, value, where) => {
  if (!store.has(viewport)) store.set(viewport, new Map());
  const m = store.get(viewport);
  if (!m.has(value)) m.set(value, { count: 0, where: [] });
  const rec = m.get(value);
  rec.count += 1;
  if (rec.where.length < 4) rec.where.push(where);
};

export default {
  name: 'rhythm',
  // Two widths only. The rhythm is a design decision per breakpoint, so
  // comparing a phone gap against a desktop gap would be meaningless, and
  // measuring at four widths quadruples the noise without adding a defect
  // class.
  viewports: ['phone-390', 'desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const containerSel = ctx.cfg.selectors.bandContainer;

    const data = await page.evaluate((sel) => {
      const main = document.querySelector(sel);
      if (!main) return null;

      const kids = [...main.children].filter((el) => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        return el.getBoundingClientRect().height > 40;
      });
      if (!kids.length) return null;

      const round = (v) => Math.round(parseFloat(v) || 0);

      /*
        The first gap. Measure from the bottom of whatever page chrome sits
        above the first content band to the top of that band's CONTENT, not
        the band box - a band's own top padding is the thing that drifts, and
        measuring box-to-box would report a constant zero.
      */
      const first = kids[0];
      const firstCs = getComputedStyle(first);

      // Distinguish a hero/header band from a content band: chrome is the
      // thing directly under the site header and usually carries brand paint.
      const isChrome = /hero|header|--brand|--header/i.test(first.className?.toString?.() ?? '');
      const contentBand = isChrome ? kids[1] : kids[0];

      let gap = null;
      if (contentBand) {
        const cs = getComputedStyle(contentBand);
        gap = round(cs.paddingTop);
      }

      // Every content band's vertical padding, so a band that is quietly
      // tighter or looser than its peers shows up.
      const pads = kids.map((el) => {
        const cs = getComputedStyle(el);
        return { top: round(cs.paddingTop), bottom: round(cs.paddingBottom) };
      });

      return { gap, pads, chromeFirst: isChrome };
    }, containerSel);

    if (!data) return [];

    const where = `${ctx.route}${ctx.locale ? ` [${ctx.locale}]` : ''}`;

    if (data.gap !== null && data.gap > 0) {
      bump(firstGap, ctx.viewport, data.gap, where);
    }
    for (const p of data.pads) {
      if (p.top > 0) bump(bandPad, ctx.viewport, p.top, where);
    }

    return [];
  },

  summarise(cfg) {
    const tol = cfg.thresholds.rhythmTolerance;
    const findings = [];

    /*
      Cluster nearby values before judging. 64 and 65 are the same decision
      seen through subpixel rounding; 64 and 40 are not. Without clustering a
      1px rounding difference would be reported as drift.
    */
    const cluster = (m) => {
      const vals = [...m.entries()].sort((a, b) => a[0] - b[0]);
      const groups = [];
      for (const [v, rec] of vals) {
        const last = groups[groups.length - 1];
        if (last && v - last.value <= tol) {
          last.count += rec.count;
          last.where.push(...rec.where.slice(0, 2));
        } else {
          groups.push({ value: v, count: rec.count, where: [...rec.where] });
        }
      }
      return groups.sort((a, b) => b.count - a.count);
    };

    for (const [viewport, m] of firstGap) {
      const groups = cluster(m);
      if (groups.length <= 1) continue;
      const [dominant, ...rest] = groups;
      findings.push(
        finding({
          severity: WARN,
          probe: 'rhythm',
          id: 'first-gap-drift',
          title: `the hero-to-content gap is ${groups.length} different values`,
          detail:
            `${dominant.value}px on ${dominant.count} pages; ` +
            rest.map((g) => `${g.value}px on ${g.count} (${[...new Set(g.where)].slice(0, 3).join(', ')})`).join('; '),
          fix:
            'Give the band directly under the page chrome its own prop rather than letting each page reach for a density or padding override - ' +
            'those exist to control a short section BOTTOM, and shrinking the top is collateral, not the intent.',
          viewport,
          selector: cfg.selectors.bandContainer,
        }),
      );
    }

    for (const [viewport, m] of bandPad) {
      const groups = cluster(m);
      // A design legitimately has a couple of density steps (a normal band and
      // a compact one). More than three distinct paddings is drift, not a
      // scale.
      if (groups.length <= 3) continue;
      findings.push(
        finding({
          severity: WARN,
          probe: 'rhythm',
          id: 'band-padding-drift',
          title: `content bands carry ${groups.length} different vertical paddings`,
          detail: groups.slice(0, 6).map((g) => `${g.value}px x${g.count}`).join(', '),
          fix: 'Reduce these to a named density scale. A handful of steps is a scale; a long tail of one-offs is drift.',
          viewport,
          selector: cfg.selectors.bandContainer,
        }),
      );
    }

    firstGap.clear();
    bandPad.clear();
    return findings;
  },
};
