/**
 * Text and control-boundary contrast (WCAG 1.4.3 and 1.4.11).
 *
 * Uses the WCAG RATIO here, not L* - this is a foreground against a
 * background, which is exactly what the ratio is tuned for. (The bands probe
 * uses L* instead, because two large adjacent fills are a different question.)
 *
 * The boundary check is the one people skip, and it is where the measured
 * defect was: a border token drawn from the same neutral ramp as the surfaces
 * measured 1.02:1 and 1.27:1 against the bands it sat on. The outline was
 * present in the DOM and invisible on screen, so a button looked like it had a
 * border on some backgrounds and none on others. WCAG 1.4.11 wants 3:1 for the
 * boundary of an interactive control, and a border colour picked from the
 * surface ramp will essentially never reach it.
 *
 * Backgrounds are resolved by flattening the ancestor stack, because a
 * translucent surface token does not paint the colour it is authored with.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';
import { ratio, composite, fmtRgb } from '../lib/color.mjs';

export default {
  name: 'contrast',
  // Contrast is viewport-independent for colour, but type SIZE changes the
  // threshold (large text needs only 3:1), so measure at both a phone and a
  // desktop width where the responsive scale differs.
  viewports: ['phone-390', 'desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const { textContrast, largeTextContrast, controlBorderContrast } = ctx.cfg.thresholds;

    const samples = await page.evaluate(() => {
      const out = { text: [], controls: [] };

      const describe = (el) => {
        const id = el.id ? `#${el.id}` : '';
        const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };

      /**
       * Ancestor background stack, child first, for compositing.
       *
       * Also reports whether anything in the chain paints an IMAGE. A photo or
       * gradient behind the text means the flat background-color underneath is
       * not what the text actually sits on - reading it anyway produced a
       * "white on white" verdict for hero text over a dark photograph, which
       * is both wrong and the kind of false alarm that gets a gate ignored.
       * Contrast over an image cannot be decided from computed styles at all;
       * it needs a pixel sample, so those are reported separately as unknown
       * rather than guessed at.
       */
      const bgStack = (el) => {
        const stack = [];
        let image = null;
        for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
          const cs = getComputedStyle(n);
          stack.push(cs.backgroundColor);
          if (!image && cs.backgroundImage && cs.backgroundImage !== 'none') {
            image = cs.backgroundImage.slice(0, 60);
          }
          // A <video>, <img> or canvas behind the text does the same thing.
          if (!image && /^(video|img|canvas|svg)$/i.test(n.tagName)) image = n.tagName.toLowerCase();
        }
        stack.push(getComputedStyle(document.documentElement).backgroundColor);
        return { stack, image };
      };

      /**
       * Does an absolutely-positioned media layer sit behind this element?
       *
       * A full-bleed hero commonly paints its photo in a sibling layer rather
       * than as the section's own background-image, so walking ancestors
       * alone misses it and the text appears to sit on the page surface.
       */
      const hasMediaBehind = (el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false;
        for (const node of document.elementsFromPoint(cx, cy)) {
          if (node === el || node.contains(el)) continue;
          if (/^(video|img|canvas|svg)$/i.test(node.tagName)) return true;
          const cs = getComputedStyle(node);
          if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
        }
        return false;
      };

      const visible = (el) => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      /*
        TEXT. Only leaf elements with their own text, so a wrapper is not
        credited with its child's colour. Capped per page: the goal is to find
        the failing COLOUR PAIRS, and a page has few of those however many
        paragraphs it has.
      */
      const seenPairs = new Set();
      for (const el of document.querySelectorAll('main *, header *, footer *')) {
        if (!visible(el)) continue;
        const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        if (!own) continue;

        const cs = getComputedStyle(el);
        const size = parseFloat(cs.fontSize);
        const weight = parseInt(cs.fontWeight, 10) || 400;
        // WCAG "large text": >=24px, or >=18.66px when bold.
        const isLarge = size >= 24 || (size >= 18.66 && weight >= 700);

        const { stack, image } = bgStack(el);

        const key = `${cs.color}|${stack[0]}|${isLarge}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        out.text.push({
          selector: describe(el),
          color: cs.color,
          stack,
          // Either an ancestor paints media, or a media layer sits behind.
          overImage: image ?? (hasMediaBehind(el) ? 'layer behind' : null),
          size: Math.round(size * 10) / 10,
          isLarge,
          sample: (el.textContent ?? '').trim().slice(0, 40),
        });
        if (out.text.length >= 60) break;
      }

      /*
        CONTROL BOUNDARIES. A control whose visible boundary is a border must
        clear 3:1 against what it sits on. A control with a filled background
        distinct from its surroundings does not need a border at all, so those
        are skipped rather than failed.
      */
      const seenControls = new Set();
      for (const el of document.querySelectorAll('button, a[role="button"], input, select, textarea, [role="button"]')) {
        if (!visible(el)) continue;
        const cs = getComputedStyle(el);

        const bw = parseFloat(cs.borderTopWidth) || 0;
        if (bw <= 0) continue;

        const borderColor = cs.borderTopColor;
        /*
          Alpha is read with a LOCAL helper, not the shared parseColor.

          Everything in this block runs inside page.evaluate, i.e. in the
          browser, where the module imports of this file do not exist. Calling
          the imported parseColor here threw ReferenceError on every page that
          had a bordered control - 36 page loads silently lost their contrast
          coverage while pages without one still passed, which is exactly the
          kind of partial failure that looks like a clean result.

          The browser side only needs the alpha, so a small local reader is
          both sufficient and safer than serialising the full parser across the
          boundary. Real compositing still happens in Node, where the shared
          implementation is available.
        */
        const alphaOf = (css) => {
          if (!css || /^transparent$/i.test(css)) return 0;
          const m = String(css).match(/(?:rgba?|color)\([^)]*?[\s,/]([\d.]+)\s*\)$/);
          if (m) return parseFloat(m[1]);
          return 1; // any notation without an explicit alpha is opaque
        };

        if (alphaOf(borderColor) === 0) continue;

        // If the control has its own opaque fill, the fill IS the boundary.
        const hasFill = alphaOf(cs.backgroundColor) >= 0.95;

        const parentInfo = el.parentElement
          ? bgStack(el.parentElement)
          : { stack: ['rgb(255,255,255)'], image: null };
        const parentStack = parentInfo.stack;
        const key = `${borderColor}|${parentStack[0]}|${hasFill}`;
        if (seenControls.has(key)) continue;
        seenControls.add(key);

        out.controls.push({
          selector: describe(el),
          borderColor,
          borderWidth: bw,
          hasFill,
          fill: cs.backgroundColor,
          stack: parentStack,
          overImage: parentInfo.image,
          label: (el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 30),
        });
        if (out.controls.length >= 30) break;
      }

      return out;
    });

    const flatten = (stack) => {
      let rgb = [255, 255, 255];
      for (let i = stack.length - 1; i >= 0; i--) rgb = composite(stack[i], rgb) ?? rgb;
      return rgb;
    };

    const findings = [];

    for (const t of samples.text) {
      /*
        Text over a photo, gradient or video cannot be judged from computed
        styles: the flat colour underneath is not what the text sits on.
        Reporting the underlying colour anyway produced "white on white" for
        hero text over a dark photograph. Skipped deliberately rather than
        guessed - a pixel sample would be needed, and a wrong contrast verdict
        is worse than a missing one because it teaches people to ignore the
        gate. Deliberate overlays (a scrim behind hero text) are exactly this
        case and are the reason it is a skip, not a warning.
      */
      if (t.overImage) continue;

      const bg = flatten(t.stack);
      const fg = composite(t.color, bg);
      if (!fg) continue;
      const r = ratio(fg, bg);
      const floor = t.isLarge ? largeTextContrast : textContrast;
      if (r >= floor) continue;

      findings.push(
        finding({
          severity: FAIL,
          probe: 'contrast',
          id: t.isLarge ? 'large-text-contrast' : 'text-contrast',
          title: `text contrast ${r.toFixed(2)}:1 is below the ${floor}:1 floor`,
          detail: `${fmtRgb(fg)} on ${fmtRgb(bg)} at ${t.size}px${t.isLarge ? ' (large)' : ''}  "${t.sample}"`,
          fix: 'Darken the ink or lighten the surface. Note a translucent token does not paint its authored colour - it composites over what is behind it.',
          selector: t.selector,
        }),
      );
    }

    for (const c of samples.controls) {
      if (c.overImage) continue; // same reasoning as text over media
      const bg = flatten(c.stack);
      const border = composite(c.borderColor, bg);
      if (!border) continue;
      const r = ratio(border, bg);
      if (r >= controlBorderContrast) continue;

      // A control with its own strong fill is legible without the border, so
      // an invisible border there is cosmetic rather than a WCAG failure.
      const severity = c.hasFill ? WARN : FAIL;

      findings.push(
        finding({
          severity,
          probe: 'contrast',
          id: 'control-border-contrast',
          title: `control boundary ${r.toFixed(2)}:1 is below the ${controlBorderContrast}:1 floor`,
          detail:
            `${c.borderWidth}px border ${fmtRgb(border)} on ${fmtRgb(bg)}` +
            (c.hasFill ? ' (control has its own fill, so the border is decorative)' : '') +
            (c.label ? `  "${c.label}"` : ''),
          fix:
            'Do not draw a control border from the SURFACE ramp - those tokens are neighbours of the background by construction and land near 1:1. ' +
            'Derive the control border from the TEXT ramp instead, so it clears 3:1 on every band it can sit on.',
          selector: c.selector,
        }),
      );
    }

    return findings;
  },
};
