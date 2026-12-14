/**
 * Safari / WebKit / iOS specific defects.
 *
 * The rest of the suite runs in WebKit too, so a layout that breaks only in
 * Safari is already caught by the geometry probes. This probe covers the
 * things that are Safari-specific in KIND rather than in measurement - where
 * Chromium is perfectly happy and the page is still broken on a phone.
 *
 * The recurring theme is that Safari's viewport is not a fixed box and its
 * autoplay policy is not a fixed rule. Both change under the user's control
 * (address bar showing or hidden, Low Power Mode on or off), and code that
 * assumes otherwise fails only for some visitors some of the time - which is
 * exactly the kind of bug that survives review.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

export default {
  name: 'safari',
  engines: ['webkit'],
  viewports: ['phone-390', 'desktop-1440'],

  async run(page, ctx) {
    const data = await page.evaluate(() => {
      const out = {
        vhUsers: [],
        videos: [],
        colorScheme: null,
        stickyNoInset: [],
        backdropFilter: [],
        overscroll: null,
      };

      const describe = (el) => {
        const id = el.id ? `#${el.id}` : '';
        const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };

      /*
        `color-scheme` on the root. Without it, iOS Safari in dark appearance
        darkens the things CSS does not paint - form controls, select menus,
        and the canvas behind rubber-band overscroll - so a light-only page
        picks up black edges after sunset. A site that has not art-directed a
        dark repaint must say `color-scheme: only light` to prevent that.
      */
      out.colorScheme = getComputedStyle(document.documentElement).colorScheme;

      /*
        A tall element sized in vh. On iOS 100vh is the viewport WITHOUT the
        browser chrome, so a 100vh hero is taller than the visible area and its
        bottom edge sits under the address bar. Detected from the inline/style
        text rather than the computed value, because the computed value is
        already resolved to px and the unit is gone.
      */
      for (const el of document.querySelectorAll('[style*="vh"]')) {
        out.vhUsers.push({ selector: describe(el), style: el.getAttribute('style').slice(0, 90) });
        if (out.vhUsers.length >= 8) break;
      }

      /*
        Autoplaying video. Safari refuses autoplay outright in Low Power Mode -
        even muted and playsinline - so a hero loop that is the only thing in
        its slot leaves a blank rectangle for a meaningful share of visitors.
        The element needs a poster so there is something to see, and controls
        or a click-to-play affordance so there is something to do.
      */
      for (const v of document.querySelectorAll('video')) {
        out.videos.push({
          selector: describe(v),
          autoplay: v.hasAttribute('autoplay'),
          muted: v.muted || v.hasAttribute('muted'),
          playsInline: v.hasAttribute('playsinline') || v.hasAttribute('webkit-playsinline'),
          poster: v.getAttribute('poster'),
          controls: v.hasAttribute('controls'),
          paused: v.paused,
          readyState: v.readyState,
        });
      }

      /*
        position: sticky with no inset. Safari resolves a sticky element with
        no top/bottom differently from Chromium: it simply never sticks, so a
        sticky header silently scrolls away only on iOS.
      */
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'sticky') continue;
        const none = ['top', 'right', 'bottom', 'left'].every((s) => cs[s] === 'auto');
        if (none) out.stickyNoInset.push({ selector: describe(el) });
        if (out.stickyNoInset.length >= 5) break;
      }

      /*
        backdrop-filter without the -webkit- prefix. Older iOS still needs it,
        and the fallback is not a degraded blur but NO blur at all - so text
        laid over a "frosted" panel can land on the raw content behind it.
      */
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter ?? '';
        const wbf = cs.webkitBackdropFilter ?? '';
        if (bf && bf !== 'none' && (!wbf || wbf === 'none')) {
          out.backdropFilter.push({ selector: describe(el), filter: bf.slice(0, 40) });
        }
        if (out.backdropFilter.length >= 5) break;
      }

      out.overscroll = getComputedStyle(document.body).overscrollBehaviorY;

      return out;
    });

    const findings = [];

    // --- color-scheme -----------------------------------------------------
    if (!data.colorScheme || data.colorScheme === 'normal') {
      findings.push(
        finding({
          severity: WARN,
          probe: 'safari',
          id: 'no-color-scheme',
          title: 'the root declares no color-scheme',
          detail: `computed color-scheme is "${data.colorScheme}"`,
          fix:
            'Declare it. In dark appearance iOS Safari darkens what CSS does not paint - form fields, select menus, the canvas behind rubber-band overscroll - so a light-only page picks up black edges after sunset. ' +
            'A site with no art-directed dark theme should say `color-scheme: only light`.',
          selector: 'html',
        }),
      );
    }

    // --- vh units ---------------------------------------------------------
    for (const v of data.vhUsers.slice(0, 3)) {
      findings.push(
        finding({
          severity: WARN,
          probe: 'safari',
          id: 'vh-on-ios',
          title: 'element sized in vh',
          detail: v.style,
          fix: 'On iOS 100vh excludes the browser chrome, so the element is taller than the visible area and its bottom sits under the address bar. Use dvh, or svh for the smallest state.',
          selector: v.selector,
        }),
      );
    }

    // --- video ------------------------------------------------------------
    for (const v of data.videos) {
      if (!v.autoplay) continue;

      const problems = [];
      if (!v.muted) problems.push('not muted (Safari blocks unmuted autoplay outright)');
      if (!v.playsInline) problems.push('no playsinline (iOS takes it fullscreen instead)');
      if (!v.poster) problems.push('no poster');

      /*
        The decisive check: is it actually playing in WebKit right now? A
        paused autoplay video in a headless WebKit is the same state a visitor
        in Low Power Mode sees, and if there is no poster behind it they get a
        blank rectangle.
      */
      const blockedAndBlank = v.paused && !v.poster;

      if (!problems.length && !blockedAndBlank) continue;

      findings.push(
        finding({
          severity: blockedAndBlank ? FAIL : WARN,
          probe: 'safari',
          id: 'autoplay-fallback',
          title: blockedAndBlank
            ? 'autoplaying video is blocked in WebKit and has no poster to fall back to'
            : 'autoplaying video is missing a Safari safeguard',
          detail:
            (problems.length ? problems.join('; ') : 'blocked by policy') +
            `  [paused=${v.paused}, readyState=${v.readyState}]`,
          fix:
            'Safari refuses ALL autoplay in Low Power Mode, even muted and playsinline, so this cannot be fixed by attributes alone. ' +
            'Give the element a poster so a blocked video still shows its first frame, and a visible play affordance so the visitor can start it.',
          selector: v.selector,
        }),
      );
    }

    // --- sticky without inset --------------------------------------------
    for (const s of data.stickyNoInset) {
      findings.push(
        finding({
          severity: FAIL,
          probe: 'safari',
          id: 'sticky-no-inset',
          title: 'position: sticky with no top/bottom inset',
          detail: 'all four insets are auto',
          fix: 'Safari never sticks an element with no inset, so this scrolls away on iOS while working in Chromium. Give it an explicit top (or bottom).',
          selector: s.selector,
        }),
      );
    }

    // --- backdrop-filter --------------------------------------------------
    for (const b of data.backdropFilter) {
      findings.push(
        finding({
          severity: WARN,
          probe: 'safari',
          id: 'backdrop-filter-unprefixed',
          title: 'backdrop-filter without the -webkit- prefix',
          detail: b.filter,
          fix: 'Older iOS needs -webkit-backdrop-filter, and the fallback is NO blur rather than a weaker one - so text over the panel can land on the raw content behind it.',
          selector: b.selector,
        }),
      );
    }

    return findings;
  },
};
