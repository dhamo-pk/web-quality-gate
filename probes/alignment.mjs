/**
 * Stacked-row alignment ("the staircase").
 *
 * When a set of sibling rows stacks vertically on a phone, every row must
 * share one left edge. If each row is centred on ITS OWN content, and the rows
 * differ in width - which they will, because labels differ per locale and
 * "9+" is narrower than "250+" - each settles at a different offset and the
 * column reads as a staircase stepping across the screen.
 *
 * Measured case: four stat rows on a 390px viewport had inner widths
 * 288/288/183/237px, so they began at x=51/51/104/76.
 *
 * TWO FIXES THAT DO NOT WORK, both recorded so they are not retried:
 *   - `justify-center` on each row: centres each row on its own content. This
 *     IS the bug.
 *   - `mx-auto w-fit`: sizes each row to its own content, then centres that.
 *     Same failure by a different route - measured at the same x=51/51/104/76.
 * The fix that works is full-width rows with a flex-start origin, so every row
 * begins at the same x whatever its label says.
 *
 * Detection is deliberately conservative. Flagging any two nearby elements
 * with different left edges would fire on every intentionally-centred heading
 * on the site. So a group only qualifies when its members are siblings, share
 * a role, and are genuinely stacked (no horizontal overlap).
 */
import { finding, FAIL } from '../lib/report.mjs';

export default {
  name: 'alignment',
  // A staircase is a stacking defect: it only exists once the row collapses to
  // one column. On desktop the same elements sit in separate grid columns and
  // different offsets are correct.
  viewports: ['phone-320', 'phone-390', 'tablet-768'],
  // Geometry is engine-independent enough that running it twice adds cost and
  // no coverage. WebKit-specific layout differences are the safari probe's job.
  engines: ['chromium'],

  async run(page, ctx) {
    const tol = ctx.cfg.thresholds.alignTolerance;
    const explicit = ctx.cfg.selectors.alignGroup;
    const ignore = ctx.cfg.selectors.ignore.join(',');

    const groups = await page.evaluate(
      ({ explicitSel, ignoreSel, tol }) => {
        const ignored = ignoreSel ? new Set(document.querySelectorAll(ignoreSel)) : new Set();
        const isIgnored = (el) => {
          for (let n = el; n; n = n.parentElement) if (ignored.has(n)) return true;
          return false;
        };

        const describe = (el) => {
          const id = el.id ? `#${el.id}` : '';
          const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 3).join('.') : '';
          return `${el.tagName.toLowerCase()}${id}${cls}`;
        };

        /*
          Role signature. Two siblings play the same role if they are the same
          element type with a comparable class set. Exact class equality is too
          strict (an "active" or "first" modifier would split a real group) and
          tag alone is far too loose, so compare the sorted class list minus
          obvious state modifiers.
        */
        const STATE = /^(is-|has-|active|current|selected|open|first|last|odd|even)/;
        const roleOf = (el) => {
          const cls = [...(el.classList ?? [])]
            .filter((c) => !STATE.test(c))
            .sort()
            .join(' ');
          return `${el.tagName}|${cls}`;
        };

        const visible = (el) => {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        const out = [];

        // Candidate containers: explicit opt-ins first, then any element with
        // 3+ element children (2 is too small a sample to call a pattern).
        const containers = new Set([
          ...(explicitSel ? document.querySelectorAll(explicitSel) : []),
          ...[...document.querySelectorAll('body *')].filter(
            (el) => el.children.length >= 3,
          ),
        ]);

        for (const container of containers) {
          if (isIgnored(container)) continue;

          const kids = [...container.children].filter((el) => !isIgnored(el) && visible(el));
          if (kids.length < 3) continue;

          // Group siblings by role.
          const byRole = new Map();
          for (const el of kids) {
            const r = roleOf(el);
            if (!byRole.has(r)) byRole.set(r, []);
            byRole.get(r).push(el);
          }

          for (const [role, members] of byRole) {
            if (members.length < 3) continue;

            const rects = members.map((el) => ({ el, r: el.getBoundingClientRect() }));

            /*
              Are they actually STACKED? Only a single column can staircase.
              Require that no two members overlap horizontally-and-vertically
              in the way a real row would: each member must start below the
              previous one's top. A multi-column grid fails this and is
              correctly skipped.
            */
            const sorted = [...rects].sort((a, b) => a.r.top - b.r.top);
            let stacked = true;
            for (let i = 1; i < sorted.length; i++) {
              // Vertical progression, and horizontal ranges that overlap
              // (same column) rather than sit side by side.
              const prev = sorted[i - 1].r;
              const cur = sorted[i].r;
              if (cur.top < prev.bottom - 1) { stacked = false; break; }
              const overlapX = Math.min(prev.right, cur.right) - Math.max(prev.left, cur.left);
              if (overlapX <= 0) { stacked = false; break; }
            }
            if (!stacked) continue;

            const lefts = sorted.map((x) => x.r.left);
            const widths = sorted.map((x) => x.r.width);
            const spread = Math.max(...lefts) - Math.min(...lefts);
            if (spread <= tol) continue;

            /*
              Distinguish a staircase from a legitimately centred stack.

              If every member is centred within the container to within
              tolerance, the author asked for centring and the differing left
              edges are the correct consequence. That is only a defect when the
              members are ALSO visibly different widths - which is what makes
              the icons step across - so require a real width spread too.

              A centred stack of equal-width items is fine and is skipped.
            */
            const cRect = container.getBoundingClientRect();
            const centred = sorted.every((x) => {
              const leftGap = x.r.left - cRect.left;
              const rightGap = cRect.right - x.r.right;
              return Math.abs(leftGap - rightGap) <= tol + 1;
            });
            const widthSpread = Math.max(...widths) - Math.min(...widths);

            // A centred stack whose members are all the same width has no
            // staircase to see.
            if (centred && widthSpread <= tol) continue;

            /*
              The tell that separates "author centred this" from "each row
              centred itself": when rows are individually centred, the left
              offsets track the width differences exactly - a row 100px
              narrower starts 50px further right. Correlate them.
            */
            const selfCentred = sorted.every((x, i) => {
              const expected = (Math.max(...widths) - widths[i]) / 2;
              const actual = lefts[i] - Math.min(...lefts);
              return Math.abs(expected - actual) <= tol + 1;
            });

            const cs = getComputedStyle(container);

            out.push({
              container: describe(container),
              role,
              count: members.length,
              spread: Math.round(spread * 10) / 10,
              widthSpread: Math.round(widthSpread * 10) / 10,
              lefts: lefts.map((v) => Math.round(v * 10) / 10),
              widths: widths.map((v) => Math.round(v)),
              selfCentred,
              display: cs.display,
              justify: cs.justifyContent,
              childJustify: getComputedStyle(sorted[0].el).justifyContent,
              childWidth: getComputedStyle(sorted[0].el).width,
            });
          }
        }
        return out;
      },
      { explicitSel: explicit, ignoreSel: ignore, tol },
    );

    return groups.map((g) =>
      finding({
        severity: FAIL,
        probe: 'alignment',
        id: 'staircase',
        title: 'stacked rows do not share a left edge',
        detail:
          `${g.count} stacked siblings start at x=${g.lefts.join('/')} ` +
          `(${g.spread}px spread) with widths ${g.widths.join('/')}px` +
          (g.selfCentred ? ' - each row is centred on its own content' : ''),
        fix: g.selfCentred
          ? 'Each row is sizing/centring itself, so differing label widths produce differing offsets. ' +
            'Make the rows full width with a flex-start origin. Do NOT reach for `mx-auto w-fit` - ' +
            'it sizes each row to its own content and reproduces the same staircase.'
          : 'Give the stacked rows a shared origin (full width + flex-start) rather than per-row centring.',
        selector: `${g.container} > ${g.role.split('|')[0].toLowerCase()}`,
      }),
    );
  },
};
