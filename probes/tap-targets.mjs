/**
 * Touch target size (WCAG 2.5.8 / 2.5.5, iOS HIG).
 *
 * A control smaller than about 44px square is hard to hit with a thumb, and
 * the miss lands on whatever is next to it. The spec is more forgiving than
 * the folklore though: a small target is acceptable when it has enough clear
 * space around it, because the failure mode is hitting the NEIGHBOUR, not
 * hitting nothing. So this measures spacing as well as size and only fails
 * when both are tight.
 *
 * Inline links inside a paragraph are exempt. A link in running text cannot be
 * 44px tall without breaking the line box, the spec explicitly excepts them,
 * and flagging them buries the real findings under every article on the site.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

export default {
  name: 'tap-targets',
  // A pointer-driven desktop has no thumb problem. Phones and tablets only.
  viewports: ['phone-320', 'phone-390', 'tablet-768'],
  engines: ['chromium'],

  async run(page, ctx) {
    const { tapTarget, tapTargetSpacing } = ctx.cfg.thresholds;
    const ignore = ctx.cfg.selectors.ignore.join(',');

    const small = await page.evaluate(
      ({ min, spacing, ignoreSel }) => {
        const ignored = ignoreSel ? new Set(document.querySelectorAll(ignoreSel)) : new Set();
        const isIgnored = (el) => {
          for (let n = el; n; n = n.parentElement) if (ignored.has(n)) return true;
          return false;
        };

        const describe = (el) => {
          const id = el.id ? `#${el.id}` : '';
          const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
          return `${el.tagName.toLowerCase()}${id}${cls}`;
        };

        const CONTROLS = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [onclick]';
        const controls = [...document.querySelectorAll(CONTROLS)].filter((el) => {
          if (isIgnored(el)) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
          if (el.disabled) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });

        const rects = controls.map((el) => ({ el, r: el.getBoundingClientRect() }));
        const out = [];

        /*
          WCAG 2.5.8 (AA) is the 24px rule, and it is what this measures.

          The AAA criterion is 44px, and holding a site to it reported 215
          failures on a reasonable page - every filter pill, every nav link,
          every item in a deliberate group. A gate that fires on the entire
          navigation is not telling anyone anything.

          2.5.8 asks whether a 24px-diameter circle centred on each target
          would OVERLAP the circle of a neighbour. That is the real question -
          can the thumb land on the wrong one - and it is why adjacent items in
          a group are fine at 35px tall while an isolated 20px icon is not.
          A target at least 24px in both axes passes outright.
        */
        const AA = 24;

        for (const { el, r } of rects) {
          // Comfortably large: nothing to check.
          if (r.width >= min && r.height >= min) continue;
          // Meets the AA floor in both axes: passes 2.5.8 regardless of
          // neighbours, so only report it as an advisory below.
          const meetsAA = r.width >= AA && r.height >= AA;

          /*
            Exempt a link that sits INSIDE running text. Making it 44px tall
            would break the line box, the success criterion excepts inline
            targets in a sentence, and flagging them drowns the real findings.
            The tell is a non-block display inside a text-bearing paragraph.
          */
          const cs = getComputedStyle(el);
          const parent = el.parentElement;
          const inProse =
            parent &&
            /^(p|li|td|dd|blockquote|figcaption|span)$/i.test(parent.tagName) &&
            /inline/.test(cs.display) &&
            (parent.textContent ?? '').trim().length > (el.textContent ?? '').trim().length + 10;
          if (inProse) continue;

          /*
            Measure clear space to the nearest other control. A small target
            with room around it is acceptable under 2.5.8, because what makes a
            small target fail is hitting the neighbour.
          */
          let nearest = Infinity;
          let nearestLabel = null;
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;

          for (const other of rects) {
            if (other.el === el) continue;
            // Ignore an ancestor or descendant: a link wrapping an icon is one
            // target, and measuring the gap between them is meaningless.
            if (el.contains(other.el) || other.el.contains(el)) continue;
            const o = other.r;
            /*
              2.5.8 measures CENTRE TO CENTRE, not edge to edge. Two 35px pills
              with a 7px gap have centres 42px apart, which comfortably clears
              the 24px circles - the edge gap made them look crowded when a
              thumb has no trouble at all.
            */
            const d = Math.hypot(o.left + o.width / 2 - cx, o.top + o.height / 2 - cy);
            if (d < nearest) {
              nearest = d;
              nearestLabel = (other.el.textContent ?? '').trim().slice(0, 20);
            }
          }

          // Circles of AA diameter overlap when centres are closer than AA.
          const circlesOverlap = Number.isFinite(nearest) && nearest < AA;

          out.push({
            selector: describe(el),
            width: Math.round(r.width),
            height: Math.round(r.height),
            nearest: Number.isFinite(nearest) ? Math.round(nearest) : null,
            nearestLabel,
            meetsAA,
            label: (el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 30),
            // A real 2.5.8 failure: under the AA size AND its circle overlaps
            // a neighbour's.
            crowded: !meetsAA && circlesOverlap,
          });
          if (out.length >= 20) break;
        }
        return out;
      },
      { min: tapTarget, spacing: tapTargetSpacing, ignoreSel: ignore },
    );

    // Collapse repeats: a row of eight identical small buttons is one defect.
    const grouped = new Map();
    for (const s of small) {
      const key = `${s.selector}|${s.width}x${s.height}|${s.crowded}`;
      if (!grouped.has(key)) grouped.set(key, { ...s, count: 0 });
      grouped.get(key).count += 1;
    }

    /*
      The AAA comfort size is an aspiration, not a defect, and reporting it is
      OFF by default.

      Held to 44px, a reasonable site produced 203 warnings - every nav link,
      every filter pill, every inline action. Nobody reads 203 warnings, and a
      report that long hides the handful of real failures inside it. A project
      that genuinely wants the AAA target opts in with
      `thresholds.reportComfortSize: true`.

      The AA failures (a small target whose hit area overlaps a neighbour's)
      are always reported: those are real, and there are few of them.
    */
    const reportComfort = ctx.cfg.thresholds.reportComfortSize === true;

    return [...grouped.values()]
      .filter((s) => s.crowded || reportComfort)
      /*
        A visually-hidden skip link measures 1x1 at rest and expands on focus.
        It is a keyboard affordance that a thumb never touches, so sizing it as
        a touch target is a category error.
      */
      .filter((s) => !(s.width <= 2 && s.height <= 2))
      .map((s) =>
        finding({
          severity: s.crowded ? FAIL : WARN,
          probe: 'tap-targets',
          id: s.crowded ? 'tap-target-crowded' : 'tap-target-small',
          title: s.crowded
            ? `touch target is ${s.width}x${s.height}px and overlaps a neighbour's hit area`
            : `touch target is ${s.width}x${s.height}px, below the ${tapTarget}px comfort size`,
          detail:
            (s.label ? `"${s.label}"  ` : '') +
            (s.crowded
              ? `nearest control centre is ${s.nearest}px away${s.nearestLabel ? ` ("${s.nearestLabel}")` : ''}, inside the 24px WCAG 2.5.8 circle`
              : `centres are ${s.nearest ?? '?'}px apart, so it clears WCAG 2.5.8 (AA) but is under the ${tapTarget}px AAA comfort size`) +
            (s.count > 1 ? `  (${s.count} identical targets)` : ''),
          fix: s.crowded
            ? 'Grow the hit area or space the controls further apart. Padding counts toward the target, so the visible box can stay the size it is.'
            : `Optional: grow to ${tapTarget}px for AAA. This already passes AA, so treat it as comfort rather than compliance.`,
          selector: s.selector,
        }),
      );
  },
};
