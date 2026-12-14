/**
 * Typography consistency.
 *
 * Three defects, all measured on real projects:
 *
 * 1. ROLE DRIFT. The same role (h2, body copy, a card title) renders at
 *    different sizes on different pages because a page reached for a one-off
 *    override. The type scale stops being a scale.
 *
 * 2. A LOCALE SHIFTING THE GRID. A root font-size tweak meant for running text
 *    (`html[lang|="ta"] { font-size: 93% }`) also rescales every rem-based
 *    LAYOUT measure, because rem resolves against the root. Measured case: a
 *    max-w-6xl column became 1071px instead of 1152px and re-centred inward,
 *    so the whole page appeared to jump 40px right when the language changed.
 *
 * 3. THE WRONG FAMILY FOR THE SCRIPT. A Latin display face has no glyphs for a
 *    non-Latin script, so the browser falls through to a per-glyph system
 *    font. Measured case: a header wordmark and the nav beside it rendered in
 *    two different typefaces. An inherited family cannot fix it - an explicit
 *    family on the element beats an inherited one.
 *
 * Note this probe compares ACROSS pages, so it accumulates per-run state
 * rather than reporting from a single page. The harness gives every probe the
 * same module instance, so a module-level Map is per-run and shared - which is
 * exactly what a cross-page comparison needs.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

/** role -> Map(signature -> {count, sample}) */
const seenRoles = new Map();
/** locale -> Map(measure -> count) for the layout-grid check. */
const seenGrid = new Map();

const ROLE_SELECTORS = ['h1', 'h2', 'h3', 'p', 'li', 'button', 'a'];

export default {
  name: 'typography',
  viewports: ['desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const data = await page.evaluate((roles) => {
      const round = (v) => Math.round(parseFloat(v) * 10) / 10;

      /*
        The root font size is read unconditionally, not as part of the grid
        measurement. It is the divisor that normalises every size for a locale
        type scale, so a page without a measurable content column must still
        report it - otherwise the normalisation silently falls back to 16 and
        a rescaled locale looks like drift again.
      */
      const out = {
        roles: {},
        grid: null,
        rootFontSize: round(getComputedStyle(document.documentElement).fontSize),
        mismatchedScript: [],
      };

      for (const sel of roles) {
        const els = [...document.querySelectorAll(`main ${sel}`)].slice(0, 12);
        const sigs = [];
        for (const el of els) {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || !el.textContent?.trim()) continue;
          sigs.push({
            size: round(cs.fontSize),
            weight: cs.fontWeight,
            // Only the FIRST family matters: it is the one actually used when
            // it has the glyph, and comparing whole stacks reports noise from
            // fallback lists that never render.
            family: cs.fontFamily.split(',')[0].replace(/['"]/g, '').trim(),
            lineHeight: round(cs.lineHeight),
          });
        }
        if (sigs.length) out.roles[sel] = sigs;
      }

      /*
        The layout grid. A rem-based content column is the thing a root
        font-size change silently rescales, so measure the widest recurring
        content container rather than any single element.
      */
      const main = document.querySelector('main');
      if (main) {
        const widths = [...main.querySelectorAll('*')]
          .map((el) => Math.round(el.getBoundingClientRect().width))
          .filter((w) => w > 400);
        // The mode: the width that recurs most is the content measure.
        const counts = new Map();
        for (const w of widths) counts.set(w, (counts.get(w) ?? 0) + 1);
        let best = null;
        for (const [w, n] of counts) if (!best || n > best.n || (n === best.n && w > best.w)) best = { w, n };
        out.grid = best ? { measure: best.w } : null;
      }

      /*
        Script/family mismatch. If an element's text contains characters
        outside Latin-1 and its first family is a known Latin-only face, the
        browser is falling through per glyph.
      */
      const NON_LATIN = /[஀-௿ऀ-ॿ؀-ۿ一-鿿฀-๿]/;
      for (const el of [...document.querySelectorAll('header *, main h1, main h2')].slice(0, 40)) {
        const text = el.textContent ?? '';
        if (!NON_LATIN.test(text)) continue;
        if (el.children.length) continue; // leaf nodes only
        const cs = getComputedStyle(el);
        const first = cs.fontFamily.split(',')[0].replace(/['"]/g, '').trim();
        out.mismatchedScript.push({
          text: text.trim().slice(0, 24),
          family: first,
          stack: cs.fontFamily.slice(0, 120),
          size: round(cs.fontSize),
          tag: el.tagName.toLowerCase(),
        });
      }

      return out;
    }, ROLE_SELECTORS);

    const findings = [];
    const { route, locale } = ctx;

    /*
      --- 1. Role drift across pages -------------------------------------

      Two corrections, both learned from the first run reporting `<h3> renders
      at 10 different type signatures` on a perfectly reasonable site:

      NORMALISE FOR THE LOCALE TYPE SCALE. A site that renders a script at 93%
      produces a parallel set of every size (16px alongside 14.9px, 21.6px
      alongside 20.1px). Those are ONE decision seen twice, not drift. Sizes
      are divided by the root font-size so they compare as ratios, and the
      family is dropped from the key for the same reason - a Tamil face
      standing in for a Latin one is correct behaviour, not an outlier.

      COMPARE WITHIN A CONTEXT, NOT ACROSS THE PAGE. An <h2> that is a section
      heading and an <h2> that is a card title are different roles wearing the
      same tag, and a type scale is meant to have several steps. Only a tag
      appearing at many distinct steps signals real drift, so the threshold
      lives in summarise() rather than here.
    */
    for (const [role, sigs] of Object.entries(data.roles)) {
      if (!seenRoles.has(role)) seenRoles.set(role, new Map());
      const bucket = seenRoles.get(role);
      const root = data.rootFontSize ?? 16;
      for (const s of sigs) {
        /*
          Size as a ratio of the root, bucketed COARSELY.

          A 0.05 bucket was too fine to do the job: with a 93% root scale,
          18px/16 = 1.125 and 16.7px/14.88 = 1.122 land either side of a
          boundary, so the same decision still reported as two steps. The
          buckets that matter in a type scale are far apart (1rem, 1.25rem,
          1.5rem), so a 0.1 step separates real steps while absorbing both
          subpixel noise and the locale rescale.
        */
        const rel = Math.round((s.size / root) * 10) / 10;
        const key = `${rel}rem/${s.weight}`;
        if (!bucket.has(key)) bucket.set(key, { count: 0, where: [], px: new Set() });
        const rec = bucket.get(key);
        rec.count += 1;
        rec.px.add(s.size);
        const where = `${route}${locale ? ` [${locale}]` : ''}`;
        if (!rec.where.includes(where) && rec.where.length < 3) rec.where.push(where);
      }
    }

    // --- 2. A locale rescaling the layout grid ---------------------------
    if (data.grid) {
      const key = locale ?? '';
      if (!seenGrid.has(key)) seenGrid.set(key, new Map());
      const m = seenGrid.get(key);
      m.set(data.grid.measure, (m.get(data.grid.measure) ?? 0) + 1);
    }

    // --- 3. Script/family mismatch (reportable per page) -----------------
    // Known Latin-only faces. A face not in this list is assumed to cover the
    // script rather than guessed at, because a false accusation here sends
    // someone hunting a font bug that does not exist.
    const LATIN_ONLY = /^(Geomanist|Outfit|Inter|Poppins|Montserrat|Roboto|Open Sans|Lato|Playfair|Georgia|Helvetica|Arial|Times)/i;
    const reported = new Set();
    for (const m of data.mismatchedScript) {
      if (!LATIN_ONLY.test(m.family)) continue;
      const key = `${m.tag}|${m.family}`;
      if (reported.has(key)) continue;
      reported.add(key);
      findings.push(
        finding({
          severity: FAIL,
          probe: 'typography',
          id: 'script-family-mismatch',
          title: 'non-Latin text is asking for a Latin-only font family',
          detail: `<${m.tag}> "${m.text}" resolves to ${m.family}; stack: ${m.stack}`,
          fix:
            'The face has no glyphs for this script, so the browser falls through per glyph and the text renders in a different typeface from its neighbours. ' +
            'Set the family explicitly on this element - an inherited family cannot fix it, because an explicit family on the element beats an inherited one.',
          selector: m.tag,
        }),
      );
    }

    return findings;
  },

  /**
   * Cross-page conclusions, drawn once after the whole matrix has run.
   * The runner calls this if a probe defines it.
   */
  summarise(cfg) {
    const findings = [];

    /*
      A type scale is MEANT to have steps: a section heading and a card title
      can both be <h2> at different sizes, and flagging that is noise. What is
      not meant to happen is a long tail of one-off sizes, so report only when
      a tag exceeds a sane number of distinct steps, and name only the rare
      ones. STEP_BUDGET 4 tolerates a real scale (say hero / section / card /
      inline) while still catching the tail.
    */
    const STEP_BUDGET = 4;
    for (const [role, bucket] of seenRoles) {
      if (bucket.size <= STEP_BUDGET) continue;

      const sorted = [...bucket.entries()].sort((a, b) => b[1].count - a[1].count);
      // Anything used once or twice across the whole site, when commoner
      // siblings exist, is a one-off rather than a step in the scale.
      const rare = sorted.filter(([, r]) => r.count <= 2);
      if (!rare.length) continue;

      const px = (r) => [...r.px].sort((a, b) => a - b).join('/');

      findings.push(
        finding({
          severity: WARN,
          probe: 'typography',
          id: 'role-drift',
          title: `<${role}> uses ${bucket.size} distinct type steps, ${rare.length} of them one-offs`,
          detail:
            `common: ${sorted.filter(([, r]) => r.count > 2).map(([k, r]) => `${k} (${px(r)}px, ${r.count}x)`).join(', ')} | ` +
            `one-offs: ${rare.map(([k, r]) => `${k} (${px(r)}px at ${r.where.join(', ')})`).join('; ')}`,
          fix:
            'Pull the one-offs onto the shared scale, or give the variant its own named role. ' +
            'Sizes are compared as a ratio of the root font size, so a locale that rescales type is already accounted for - these are genuinely different steps.',
          selector: role,
        }),
      );
    }

    /*
      A locale whose content measure differs from the others has had its
      layout grid rescaled - almost always by a root font-size rule intended
      for running text only.
    */
    const measures = new Map();
    for (const [locale, m] of seenGrid) {
      let best = null;
      for (const [w, n] of m) if (!best || n > best.n) best = { w, n };
      if (best) measures.set(locale, best.w);
    }
    if (measures.size > 1) {
      const vals = [...new Set(measures.values())];
      if (vals.length > 1) {
        findings.push(
          finding({
            severity: FAIL,
            probe: 'typography',
            id: 'locale-rescales-grid',
            title: 'the content column is a different width in different locales',
            detail: [...measures.entries()].map(([l, w]) => `${l || 'default'}=${w}px`).join(', '),
            fix:
              'A root font-size rule meant for running text also rescales every rem-based LAYOUT measure, because rem resolves against the root - so the column re-centres and the whole page appears to jump when the language changes. ' +
              'Restate the column width in px for that locale: px is right here precisely because it is a layout grid rather than type, and the measure should not track the locale type scale.',
            selector: 'main',
          }),
        );
      }
    }

    seenRoles.clear();
    seenGrid.clear();
    return findings;
  },
};
