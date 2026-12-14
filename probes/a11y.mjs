/**
 * Accessibility structure and keyboard access.
 *
 * Deliberately NOT a full axe-core replacement. It covers the failures that
 * are (a) common on marketing sites built quickly, (b) invisible in a browser
 * so nobody notices them, and (c) cheap to assert from the DOM without pulling
 * in a rules engine. Contrast lives in its own probe; tap targets in another.
 *
 * The unifying property: every one of these is a page that looks completely
 * fine and is unusable for somebody.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

export default {
  name: 'a11y',
  viewports: ['desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const data = await page.evaluate(() => {
      const describe = (el) => {
        const id = el.id ? `#${el.id}` : '';
        const cls = el.classList?.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
        return `${el.tagName.toLowerCase()}${id}${cls}`;
      };

      const visible = (el) => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const out = {
        landmarks: {
          main: document.querySelectorAll('main, [role="main"]').length,
          nav: document.querySelectorAll('nav, [role="navigation"]').length,
          header: document.querySelectorAll('header, [role="banner"]').length,
          footer: document.querySelectorAll('footer, [role="contentinfo"]').length,
        },
        imagesNoAlt: [],
        emptyLinks: [],
        unlabelledInputs: [],
        positiveTabindex: [],
        skipLink: false,
        focusHidden: [],
        genericLinkText: [],
      };

      // --- images without alt ----------------------------------------------
      for (const img of document.querySelectorAll('img')) {
        if (!visible(img)) continue;
        // alt="" is CORRECT for a decorative image - it tells a screen reader
        // to skip it. Only a MISSING attribute is a defect, because then the
        // reader falls back to announcing the filename.
        if (img.getAttribute('alt') === null) {
          out.imagesNoAlt.push({ selector: describe(img), src: (img.currentSrc || img.src || '').slice(-50) });
        }
      }

      // --- links and buttons with no accessible name -----------------------
      for (const el of document.querySelectorAll('a[href], button, [role="button"]')) {
        if (!visible(el)) continue;
        const text = (el.textContent ?? '').trim();
        const label = el.getAttribute('aria-label')?.trim();
        const labelledBy = el.getAttribute('aria-labelledby');
        const title = el.getAttribute('title')?.trim();
        // An icon-only control is named by its image's alt if it has one.
        const imgAlt = [...el.querySelectorAll('img')].map((i) => i.getAttribute('alt')?.trim()).find(Boolean);
        const svgTitle = el.querySelector('svg title')?.textContent?.trim();

        if (!text && !label && !labelledBy && !title && !imgAlt && !svgTitle) {
          out.emptyLinks.push({ selector: describe(el), html: el.outerHTML.slice(0, 80) });
        } else if (text && /^(click here|here|read more|more|learn more|link|this)$/i.test(text)) {
          // A screen-reader user can list every link on a page out of context.
          // "Read more" x12 is a list of twelve identical entries.
          out.genericLinkText.push({ selector: describe(el), text });
        }
      }

      // --- form controls with no label --------------------------------------
      for (const el of document.querySelectorAll('input, select, textarea')) {
        if (!visible(el)) continue;
        const type = el.getAttribute('type');
        if (type === 'hidden' || type === 'submit' || type === 'button') continue;

        const id = el.id;
        const hasLabel = id && document.querySelector(`label[for="${CSS.escape(id)}"]`);
        const wrapped = el.closest('label');
        const aria = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');

        if (!hasLabel && !wrapped && !aria) {
          out.unlabelledInputs.push({
            selector: describe(el),
            type: type ?? el.tagName.toLowerCase(),
            // A placeholder is NOT a label: it disappears the moment you type,
            // and many readers do not announce it at all.
            placeholder: el.getAttribute('placeholder') ?? null,
          });
        }
      }

      // --- positive tabindex -------------------------------------------------
      for (const el of document.querySelectorAll('[tabindex]')) {
        const t = Number(el.getAttribute('tabindex'));
        if (t > 0) out.positiveTabindex.push({ selector: describe(el), tabindex: t });
      }

      // --- skip link ----------------------------------------------------------
      const first = document.querySelector('a[href^="#"]');
      out.skipLink = Boolean(first && /skip|main|content/i.test(first.textContent + (first.getAttribute('href') ?? '')));

      // --- focus visibility ---------------------------------------------------
      /*
        outline:none with nothing put back. A keyboard user then has no idea
        where they are on the page. Checked on the rule rather than by focusing
        each control, because focusing mutates the page and this probe is
        read-only.
      */
      for (const el of document.querySelectorAll('a[href], button, input, select, textarea')) {
        if (!visible(el)) continue;
        const cs = getComputedStyle(el);
        const noOutline = cs.outlineStyle === 'none' || parseFloat(cs.outlineWidth) === 0;
        if (!noOutline) continue;
        // A box-shadow or a border change can serve as the focus ring instead,
        // but neither is visible in the RESTING state, so this can only flag
        // the suspicion rather than prove it.
        out.focusHidden.push({ selector: describe(el) });
        if (out.focusHidden.length >= 3) break;
      }

      return out;
    });

    const findings = [];
    const { landmarks } = data;

    if (landmarks.main === 0)
      findings.push(
        finding({
          severity: FAIL, probe: 'a11y', id: 'no-main-landmark',
          title: 'page has no <main> landmark',
          detail: 'a screen-reader user cannot jump past the navigation',
          fix: 'Wrap the page content in <main>. It is the target of "skip to content" and the first thing landmark navigation offers.',
          selector: 'body',
        }),
      );
    if (landmarks.main > 1)
      findings.push(
        finding({
          severity: WARN, probe: 'a11y', id: 'multiple-main',
          title: `page has ${landmarks.main} <main> landmarks`,
          detail: 'only one is allowed',
          fix: 'Keep one <main> per page.',
          selector: 'main',
        }),
      );

    const group = (list, id, title, fix, severity = FAIL, fmt = (x) => x.selector) => {
      if (!list.length) return;
      findings.push(
        finding({
          severity, probe: 'a11y', id,
          title: `${list.length} ${title}`,
          detail: list.slice(0, 4).map(fmt).join('; ') + (list.length > 4 ? ` +${list.length - 4} more` : ''),
          fix,
          selector: list[0].selector,
        }),
      );
    };

    group(
      data.imagesNoAlt, 'img-no-alt', 'images have no alt attribute',
      'Add alt. A decorative image takes alt="" which tells the reader to skip it; a MISSING attribute makes it announce the filename instead.',
      FAIL, (x) => `${x.selector} (${x.src})`,
    );

    group(
      data.emptyLinks, 'no-accessible-name', 'links or buttons have no accessible name',
      'An icon-only control needs aria-label, or a <title> in its SVG. Without one it is announced as "link" with nothing else.',
      FAIL, (x) => x.html,
    );

    group(
      data.unlabelledInputs, 'input-no-label', 'form controls have no label',
      'Associate a <label for>, wrap the control in a label, or set aria-label. A placeholder is NOT a label: it vanishes as soon as the field has content.',
      FAIL, (x) => `${x.selector}[type=${x.type}]${x.placeholder ? ` placeholder="${x.placeholder}"` : ''}`,
    );

    group(
      data.positiveTabindex, 'positive-tabindex', 'elements use a positive tabindex',
      'A positive tabindex pulls the element out of document order and ahead of everything else, so the tab sequence stops matching the visual one. Use 0, and fix the order in the DOM.',
      WARN, (x) => `${x.selector} tabindex=${x.tabindex}`,
    );

    group(
      data.genericLinkText, 'generic-link-text', 'links use generic text',
      'A screen-reader user can list every link on the page out of context, where a dozen "Read more" entries are indistinguishable. Name the destination.',
      WARN, (x) => `"${x.text}" (${x.selector})`,
    );

    if (data.focusHidden.length)
      findings.push(
        finding({
          severity: WARN, probe: 'a11y', id: 'focus-ring-removed',
          title: 'interactive elements have their outline removed',
          detail: data.focusHidden.map((x) => x.selector).join(', ') + ' (checked at rest; a :focus-visible ring may still be defined)',
          fix:
            'If outline:none is set, put a visible focus style back with :focus-visible. Without one a keyboard user has no way to tell where they are on the page.',
          selector: data.focusHidden[0].selector,
        }),
      );

    if (!data.skipLink)
      findings.push(
        finding({
          severity: WARN, probe: 'a11y', id: 'no-skip-link',
          title: 'no "skip to content" link',
          detail: 'the first in-page link is not a skip link',
          fix: 'Add a visually-hidden link to #main as the first focusable element, so a keyboard user is not made to tab through the whole nav on every page.',
          selector: 'body',
        }),
      );

    return findings;
  },
};
