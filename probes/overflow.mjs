/**
 * Horizontal overflow.
 *
 * Two distinct defects, and the second is the dangerous one:
 *
 * 1. PAGE overflow - the document is wider than the viewport, so the whole
 *    page scrolls sideways. Visible, annoying, usually noticed.
 *
 * 2. ELEMENT overflow - a child renders outside a container whose overflow is
 *    `visible`. There is no scrollbar, because nothing is scrollable: the
 *    content is simply painted outside the box and is UNREACHABLE. Measured
 *    case: a month grid needed 402px of cells inside a 332px container at
 *    390px, so Saturday and Sunday rendered on the page background with their
 *    labels clipped mid-word, and no scrollbar existed to reach them.
 *
 * The usual root cause of (2) is a flex or grid child refusing to shrink. A
 * flex item and a grid item both default to `min-width: auto`, which means
 * "never narrower than my content". Anything with a long unbreakable string,
 * a fixed-width icon row, or `aspect-square` tying width to a content-driven
 * height will push its parent wide rather than yield. `min-w-0` is the fix
 * often enough that it is named in the remedy.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

export default {
  name: 'overflow',
  // Overflow is a narrow-viewport defect by nature, but desktop is included
  // because a long locale can overflow a fixed-width bar at any width.
  async run(page, ctx) {
    const { viewport } = ctx;
    const ignore = ctx.cfg.selectors.ignore.join(',');

    /*
      Measure against the CONFIGURED width, not window.innerWidth.

      Two ways the browser's self-reported width lies about a phone:

      1. With `isMobile` emulation and NO <meta name="viewport">, the engine
         applies a 980px virtual viewport and zooms out. A 390px probe then
         measures a 980px page, nothing overflows, and a site that is broken
         on every real phone reports a clean pass.

      2. Even WITH the meta tag, Chromium expands the visual viewport to
         contain overflowing content - measured 666px on a 390px context whose
         content ran to 666px. Comparing against innerWidth therefore compares
         the overflow against itself and always finds zero.

      The configured width is the ground truth: it is the device we claim to
      support. Case (1) is also reported in its own right, because a missing
      viewport meta invalidates every mobile measurement on the page.
    */
    const targetWidth = ctx.cfg.viewports.find((v) => v.name === viewport)?.width ?? null;

    const result = await page.evaluate(({ ignoreSel, targetWidth }) => {
      const out = { page: null, elements: [], noViewportMeta: false, innerWidth: window.innerWidth };
      const de = document.documentElement;

      const meta = document.querySelector('meta[name="viewport"]');
      out.noViewportMeta = !meta || !/width\s*=\s*device-width/i.test(meta.content ?? '');

      // The width we hold the page to. Falls back to innerWidth when the
      // runner could not supply one.
      const W = targetWidth ?? window.innerWidth;

      // Page-level. scrollWidth rounds, so a 0.5px subpixel artefact would
      // report as a 1px overflow; require >1 to be a real one.
      const overhang = de.scrollWidth - W;
      if (overhang > 1) {
        out.page = { scrollWidth: de.scrollWidth, clientWidth: W, overhang };
      }

      const ignored = ignoreSel ? new Set(document.querySelectorAll(ignoreSel)) : new Set();
      const isIgnored = (el) => {
        for (let n = el; n; n = n.parentElement) if (ignored.has(n)) return true;
        return false;
      };

      /*
        Find the nearest ancestor that would actually CLIP this element. An
        ancestor with overflow visible does not clip, so a child sticking out
        of it is still painted - which is the unreachable-content case. We
        report against the nearest clipping box, or the viewport if none.
      */
      const clipperOf = (el) => {
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
          const ov = getComputedStyle(n).overflowX;
          if (ov !== 'visible') return n;
        }
        return null;
      };

      const describe = (el) => {
        const id = el.id ? `#${el.id}` : '';
        const cls = el.classList?.length
          ? '.' + [...el.classList].slice(0, 3).join('.')
          : '';
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };

      const seen = new Set();
      for (const el of document.querySelectorAll('body *')) {
        if (isIgnored(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        // Fixed and sticky elements are positioned against the viewport, and
        // an off-canvas drawer or a slide-in panel legitimately sits outside
        // it while closed. Those are not overflow defects.
        if (cs.position === 'fixed' || cs.position === 'sticky') continue;

        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;

        // A. Element extends past the viewport's right edge.
        const pastViewport = r.right - W;

        // B. Element extends past its nearest clipping ancestor.
        const clipper = clipperOf(el);
        let pastClipper = 0;
        let clipperDesc = null;
        if (clipper) {
          const cr = clipper.getBoundingClientRect();
          // Only meaningful if the clipper is not itself scrollable in x. If
          // it scrolls, the content is reachable and that is a design choice.
          const scrollable = clipper.scrollWidth > clipper.clientWidth + 1;
          if (!scrollable) {
            pastClipper = r.right - cr.right;
            clipperDesc = describe(clipper);
          }
        }

        const worst = Math.max(pastViewport, pastClipper);
        if (worst <= 1) continue;

        // Report the outermost offender only. A wide child drags its whole
        // ancestor chain over the edge, and listing all twelve of them buries
        // the one element that actually needs fixing.
        let ancestorReported = false;
        for (let n = el.parentElement; n; n = n.parentElement) {
          if (seen.has(n)) { ancestorReported = true; break; }
        }
        if (ancestorReported) continue;
        seen.add(el);

        const parent = el.parentElement;
        const pcs = parent ? getComputedStyle(parent) : null;
        const inFlexOrGrid = pcs && /flex|grid/.test(pcs.display);
        const minW = cs.minWidth;

        out.elements.push({
          selector: describe(el),
          width: Math.round(r.width),
          right: Math.round(r.right),
          pastViewport: Math.round(pastViewport),
          pastClipper: Math.round(pastClipper),
          clipper: clipperDesc,
          clipperWidth: clipper ? Math.round(clipper.getBoundingClientRect().width) : null,
          // The two flags that pick the remedy.
          rigidChild: Boolean(inFlexOrGrid && minW === 'auto'),
          aspectRatio: cs.aspectRatio !== 'auto' ? cs.aspectRatio : null,
        });

        if (out.elements.length >= 12) break;
      }
      return out;
    }, { ignoreSel: ignore, targetWidth });

    const findings = [];

    /*
      A missing viewport meta is reported once, at the narrowest viewport only.
      It is a document-level defect, and repeating it per width buries the
      layout findings underneath it.
    */
    if (result.noViewportMeta && viewport === ctx.cfg.viewports[0]?.name) {
      findings.push(
        finding({
          severity: FAIL,
          probe: 'overflow',
          id: 'no-viewport-meta',
          title: 'no <meta name="viewport"> with width=device-width',
          detail:
            `the engine fell back to a ${result.innerWidth}px virtual viewport and zoomed out; ` +
            'every mobile measurement on this page is meaningless until this is fixed',
          fix: '<meta name="viewport" content="width=device-width, initial-scale=1"> in <head>.',
          selector: 'head',
        }),
      );
    }

    if (result.page) {
      findings.push(
        finding({
          severity: FAIL,
          probe: 'overflow',
          id: 'page-scrolls-x',
          title: 'page scrolls horizontally',
          detail: `document is ${result.page.scrollWidth}px inside a ${result.page.clientWidth}px viewport (${result.page.overhang}px over)`,
          fix: 'Find the widest element below; the page is being pushed by one of them.',
          selector: 'html',
        }),
      );
    }

    /*
      Collapse siblings that share a cause into one finding.

      Seven grid cells overflowing a row is ONE defect - the row does not fit -
      not seven. Reporting each cell buries every other finding on the page and
      makes the report scale with the size of the grid rather than the number
      of bugs. Group by selector signature and report the worst offender, with
      a count.
    */
    const bySelector = new Map();
    for (const e of result.elements) {
      const key = `${e.selector}|${e.clipper ?? ''}`;
      const prev = bySelector.get(key);
      if (!prev || Math.max(e.pastViewport, e.pastClipper) > Math.max(prev.pastViewport, prev.pastClipper)) {
        bySelector.set(key, { ...e, siblings: (prev?.siblings ?? 0) + 1 });
      } else {
        prev.siblings += 1;
      }
    }

    for (const e of bySelector.values()) {
      // Content painted outside a non-scrolling box is worse than a page that
      // scrolls: there is no scrollbar, so the visitor cannot reach it at all.
      const unreachable = e.pastClipper > 1 && e.clipper;

      const remedy = e.aspectRatio
        ? `aspect-ratio ${e.aspectRatio} ties width to height, and height is set by the tallest content the box can hold - that height then acts as a WIDTH floor. Use a fixed height plus min-w-0 instead.`
        : e.rigidChild
          ? 'This is a flex/grid child with min-width:auto, so it refuses to shrink below its content and pushes the parent wide. Add min-w-0 (and min-h-0 for column flex).'
          : 'Constrain the width, allow wrapping, or let the container scroll.';

      findings.push(
        finding({
          severity: unreachable ? FAIL : WARN,
          probe: 'overflow',
          id: unreachable ? 'element-unreachable' : 'element-past-viewport',
          title: unreachable
            ? 'content renders outside its container with no way to scroll to it'
            : 'element extends past the viewport',
          detail:
            (unreachable
              ? `needs ${e.width}px inside a ${e.clipperWidth}px ${e.clipper} (${e.pastClipper}px outside, overflow is not scrollable)`
              : `${e.width}px wide, ${e.pastViewport}px past the ${viewport} viewport`) +
            (e.siblings > 1 ? ` (${e.siblings} siblings overflow the same way - one defect, not ${e.siblings})` : ''),
          fix: remedy,
          selector: e.selector,
        }),
      );
    }

    return findings;
  },
};
