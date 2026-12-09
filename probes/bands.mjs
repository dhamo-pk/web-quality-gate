/**
 * Alternating band contrast (the odd/even section step).
 *
 * A page built from full-bleed sections normally alternates surface tones so
 * each section reads as its own block. That only works if the step between
 * adjacent bands is actually perceptible.
 *
 * TWO reasons the naive version of this test lies:
 *
 * 1. THE AUTHORED VALUE IS NOT WHAT SHIPS. Surface tokens are routinely
 *    translucent so a decorative layer shows through, so the painted pixel is
 *    a composite over whatever is behind it. Reading background-color and
 *    comparing the strings passes a band pair that is invisible on screen.
 *
 * 2. THE WRONG SCALE. This asserts in CIE L*, not raw luminance and not a WCAG
 *    ratio. WCAG ratios are tuned for text on a background, not two large
 *    adjacent fills. Raw luminance is worse: it is heavily compressed near
 *    black, so an identical-looking step measures ~12x smaller on a dark
 *    surface than a light one and no single threshold holds for both themes.
 *    L* is perceptually uniform, so one number works everywhere.
 *
 * Two separate defects are counted, because they need different fixes:
 *   WEAK STEP    - adjacent bands differ, but not enough to see.
 *   NO ALTERNATION - a run of adjacent bands with the SAME colour. Section
 *                    components usually default their tone to "plain", so a
 *                    page that never passes a tone renders every section
 *                    identically. Skipping same-colour pairs - as the first
 *                    version of this test did - makes the FLATTEST pages look
 *                    like passes.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';
import { lstar, composite, fmtRgb } from '../lib/color.mjs';

export default {
  name: 'bands',
  // Band tone is viewport-independent; measure once at desktop.
  viewports: ['desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const { bandDeltaL, bandMaxRun } = ctx.cfg.thresholds;
    const containerSel = ctx.cfg.selectors.bandContainer;

    const raw = await page.evaluate((sel) => {
      const container = document.querySelector(sel);
      if (!container) return null;

      const describe = (el) => {
        const id = el.id ? `#${el.id}` : '';
        const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };

      /*
        DIRECT CHILDREN ONLY.

        A Section component commonly renders a TINTED wrapper holding a
        TRANSPARENT inner <section> for the content column. Selecting
        descendants as well picks up those transparent children, which
        composite down to the backdrop and manufacture phantom adjacent pairs
        (and phantom identical runs) that no visitor ever sees.
      */
      const bands = [...container.children]
        .filter((el) => {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          // A band is a substantial horizontal slab. Small utility rows are
          // not part of the alternation.
          const r = el.getBoundingClientRect();
          if (r.height < 80) return false;
          /*
            Exclude brand chrome. A page header or hero paints its own brand
            colour and is not part of the plain/alt run; including it compares
            a header against a band, which can land at a similar lightness and
            report a false "weak step".
          */
          const cls = el.className?.toString?.() ?? '';
          if (/--header|--brand|\bhero\b|\bheader\b/i.test(cls)) return false;
          return true;
        })
        .map((el) => {
          // Collect the ancestor background stack so a translucent band can be
          // flattened to the pixel a visitor actually sees.
          const stack = [];
          for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
            stack.push(getComputedStyle(n).backgroundColor);
          }
          return {
            selector: describe(el),
            stack,
            height: Math.round(el.getBoundingClientRect().height),
            // A background IMAGE (photo, gradient) makes a flat-colour
            // comparison meaningless for that band.
            hasImage: getComputedStyle(el).backgroundImage !== 'none',
          };
        });

      return {
        body: getComputedStyle(document.body).backgroundColor,
        html: getComputedStyle(document.documentElement).backgroundColor,
        bands,
      };
    }, containerSel);

    if (!raw) {
      return [
        finding({
          severity: WARN,
          probe: 'bands',
          id: 'no-container',
          title: `no band container found`,
          detail: `selector "${containerSel}" matched nothing`,
          fix: 'Set selectors.bandContainer in quality.config.json to the element whose children are your sections.',
          selector: containerSel,
        }),
      ];
    }

    // The opaque page backdrop everything composites onto.
    const backdrop =
      composite(raw.body, composite(raw.html, [255, 255, 255]) ?? [255, 255, 255]) ?? [255, 255, 255];

    const bands = raw.bands.map((b) => {
      // Flatten the stack outermost-first so the band lands on top.
      let rgb = backdrop;
      for (let i = b.stack.length - 1; i >= 0; i--) {
        rgb = composite(b.stack[i], rgb) ?? rgb;
      }
      return { ...b, rgb, L: lstar(rgb) };
    });

    // A page with fewer than two bands has nothing to alternate. That is a
    // legitimate layout (a single-section leaf page), not a defect.
    if (bands.length < 2) return [];

    const findings = [];

    let run = 1;
    let runStart = 0;
    const flagRun = (endIdx) => {
      if (run <= bandMaxRun) return;
      findings.push(
        finding({
          severity: FAIL,
          probe: 'bands',
          id: 'no-alternation',
          title: `${run} adjacent sections render the same colour`,
          detail: `sections ${runStart + 1}-${endIdx + 1} all paint ${fmtRgb(bands[runStart].rgb)} - the page is not alternating`,
          fix: 'Sections usually default their tone to "plain". Pass an alternating tone so consecutive bands differ.',
          selector: bands[runStart].selector,
        }),
      );
    };

    for (let i = 1; i < bands.length; i++) {
      const a = bands[i - 1];
      const b = bands[i];

      const sameColor = a.rgb.every((v, k) => Math.abs(v - b.rgb[k]) < 0.5);
      if (sameColor) {
        run += 1;
        continue;
      }
      flagRun(i - 1);
      run = 1;
      runStart = i;

      // A band carrying a photo or gradient has no single colour to compare.
      if (a.hasImage || b.hasImage) continue;

      const d = Math.abs(a.L - b.L);
      if (d < bandDeltaL) {
        findings.push(
          finding({
            severity: FAIL,
            probe: 'bands',
            id: 'weak-step',
            title: 'adjacent sections are too close in tone to read as separate bands',
            detail:
              `ΔL* ${d.toFixed(2)} (floor ${bandDeltaL}) between ${fmtRgb(a.rgb)} and ${fmtRgb(b.rgb)}`,
            fix:
              'Widen the step on the surface token. Note the authored value is not what ships if the token ' +
              'is translucent - it composites over the surface behind it, so a small alpha change moves ΔL* very little.',
            selector: b.selector,
          }),
        );
      }
    }
    flagRun(bands.length - 1);

    return findings;
  },
};
