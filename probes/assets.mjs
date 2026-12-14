/**
 * Image and media assets, measured as delivered.
 *
 * Measured as DELIVERED, not as authored. What matters is the bytes that
 * crossed the wire and the pixels that reached the layout, and both differ
 * from what is in the repo once a framework image pipeline is in the middle.
 *
 * Four defects:
 *
 *   FORMAT     - a JPEG or PNG served where WebP/AVIF would do, at a fraction
 *                of the bytes for the same visual result.
 *   OVERSIZE   - an image delivered far larger than the box it renders into.
 *                Doubly wasteful: the bytes are downloaded AND the decode
 *                happens at the larger size.
 *   UPSCALED   - the reverse. An image rendered larger than its natural size
 *                is soft, and no amount of CSS recovers detail that is not in
 *                the file.
 *   NO SLOT    - an image with no reserved space, so it pops in and pushes the
 *                page down. A direct CLS hit, and the most common one.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

export default {
  name: 'assets',
  // Delivered size depends on the viewport (srcset picks a candidate), so
  // measure at a phone and a desktop rather than once.
  viewports: ['phone-390', 'desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const maxKB = ctx.cfg.thresholds.imageMaxKB;

    /*
      Read the transfer sizes from the Resource Timing API. The DOM knows the
      natural dimensions but not the bytes, and the bytes are half the point.
      A resource served from cache reports 0, which would look like a free
      image, so those are treated as unknown rather than zero.
    */
    const data = await page.evaluate(() => {
      const timing = new Map();
      for (const e of performance.getEntriesByType('resource')) {
        if (e.initiatorType !== 'img' && !/\.(png|jpe?g|webp|avif|gif|svg)(\?|$)/i.test(e.name)) continue;
        timing.set(e.name, {
          transferKB: e.transferSize ? Math.round(e.transferSize / 1024) : null,
          decodedKB: e.decodedBodySize ? Math.round(e.decodedBodySize / 1024) : null,
        });
      }

      const dpr = window.devicePixelRatio || 1;
      const out = [];

      for (const img of document.querySelectorAll('img')) {
        const r = img.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;

        const src = img.currentSrc || img.src;
        if (!src || src.startsWith('data:')) continue;

        /*
          Only measure an image that has actually finished decoding.

          naturalWidth is 0 before load and can report an intermediate value
          for a progressive or still-streaming image, so reading it too early
          reports a large hero as "627px stretched to 1442px" when the file is
          nothing of the sort. `complete` plus a non-zero naturalWidth is the
          guarantee that what we are reading is the real decoded size.
        */
        if (!img.complete || img.naturalWidth === 0) continue;

        const t = timing.get(src) ?? {};
        const cs = getComputedStyle(img);

        out.push({
          src: src.replace(location.origin, ''),
          // Natural size is the pixels actually in the file.
          naturalW: img.naturalWidth,
          naturalH: img.naturalHeight,
          // Rendered size in CSS px; multiply by DPR for the pixels needed.
          renderW: Math.round(r.width),
          renderH: Math.round(r.height),
          dpr,
          transferKB: t.transferKB ?? null,
          /*
            Did the author reserve a slot? Three valid ways, and missing any
            one of them is not a defect:

            1. width/height attributes.
            2. An aspect-ratio, which lets the box be computed before load.
            3. A FILLED slot: the image is absolutely positioned to cover a
               parent that already has its own size. This is what next/image
               `fill` produces, and it reserves space perfectly well - the
               parent is the slot. Checking the image alone reported every
               hero and poster on the site as unreserved.
          */
          hasDimensions: Boolean(img.getAttribute('width') && img.getAttribute('height')),
          hasAspect: cs.aspectRatio !== 'auto',
          fillsParent: (() => {
            if (cs.position !== 'absolute' && cs.position !== 'fixed') return false;
            const parent = img.parentElement;
            if (!parent) return false;
            const pr = parent.getBoundingClientRect();
            // The parent must have a real height that does not depend on this
            // image, which is exactly the case when the image is out of flow.
            return pr.height > 0 && pr.width > 0;
          })(),
          loading: img.getAttribute('loading'),
          alt: img.getAttribute('alt'),
          isLazy: img.getAttribute('loading') === 'lazy',
          /*
            Does the browser pick this image from a candidate set?

            For a responsive image the DOM's intrinsic size cannot be trusted
            as the FILE's size: a hero whose source is genuinely 1672px wide
            reported naturalWidth 627 while the URL asked for w=3840. Verified
            against the file on disk - the probe was wrong, not the site.
            Any conclusion that compares natural size to rendered size is
            therefore unsafe here, so the upscale check is skipped for these
            and left to the framework's own pipeline, which chose the candidate.
          */
          responsive: Boolean(img.getAttribute('srcset') || img.getAttribute('sizes')),
        });
      }

      return { images: out };
    });

    const findings = [];
    const seen = new Set();

    for (const img of data.images) {
      // One finding per source, however many times it appears.
      if (seen.has(img.src)) continue;
      seen.add(img.src);

      const ext = (img.src.match(/\.(\w+)(?:\?|$)/) ?? [])[1]?.toLowerCase();
      const shortSrc = img.src.length > 60 ? '...' + img.src.slice(-57) : img.src;

      // --- format ---------------------------------------------------------
      if (ext === 'jpg' || ext === 'jpeg' || ext === 'png') {
        findings.push(
          finding({
            severity: WARN,
            probe: 'assets',
            id: 'legacy-format',
            title: `image served as ${ext.toUpperCase()}`,
            detail: `${shortSrc}${img.transferKB ? ` (${img.transferKB} KB)` : ''}`,
            fix:
              'Serve WebP or AVIF, which reach the same visual quality at a fraction of the bytes. ' +
              'Keep a legacy sibling only if you still support a browser that needs it - every current one does not.',
            selector: 'img',
          }),
        );
      }

      // --- oversize --------------------------------------------------------
      /*
        Compare against the RETINA requirement, not the CSS box. A 2x display
        genuinely needs twice the CSS pixels, so measuring against the box
        alone would call every correctly-sized retina image oversized. The
        threshold is generous (1.5x past what retina needs) so only real waste
        is reported.
      */
      const neededW = img.renderW * img.dpr;
      /*
        Skipped for responsive images for the same reason as the upscale check
        - the intrinsic size is not the file's size when the browser picks
        from a candidate set. It still fires for a plain <img>, which is where
        the real waste lives: a 400x356 PNG delivered into a 10x10 box.
      */
      if (!img.responsive && img.naturalW > neededW * 1.5 && img.naturalW > 200) {
        const wasteRatio = (img.naturalW / neededW).toFixed(1);
        findings.push(
          finding({
            severity: img.transferKB && img.transferKB > maxKB ? FAIL : WARN,
            probe: 'assets',
            id: 'oversized-image',
            title: `image is ${wasteRatio}x larger than it renders`,
            detail:
              `${shortSrc}: ${img.naturalW}x${img.naturalH} delivered for a ${img.renderW}x${img.renderH} box at ${img.dpr}x` +
              (img.transferKB ? ` (${img.transferKB} KB)` : ''),
            fix:
              'Resize to about ' + Math.round(neededW) + 'px wide, or provide a srcset so the browser can pick. ' +
              'The cost is paid twice: the bytes download, then the decode happens at the larger size.',
            selector: 'img',
          }),
        );
      }

      // --- upscaled --------------------------------------------------------
      if (!img.responsive && img.naturalW > 0 && img.naturalW < img.renderW * 0.9) {
        findings.push(
          finding({
            severity: WARN,
            probe: 'assets',
            id: 'upscaled-image',
            title: 'image is rendered larger than its natural size',
            detail: `${shortSrc}: ${img.naturalW}px wide file stretched to ${img.renderW}px${img.dpr > 1 ? ` (needs ${Math.round(neededW)}px at ${img.dpr}x)` : ''}`,
            fix: 'Supply a larger source. No CSS recovers detail that is not in the file - it can only make the softness bigger.',
            selector: 'img',
          }),
        );
      }

      // --- weight ----------------------------------------------------------
      if (img.transferKB && img.transferKB > maxKB) {
        findings.push(
          finding({
            severity: FAIL,
            probe: 'assets',
            id: 'image-too-heavy',
            title: `image is ${img.transferKB} KB, over the ${maxKB} KB budget`,
            detail: `${shortSrc} at ${img.naturalW}x${img.naturalH}`,
            fix: 'Re-encode at a lower quality or a smaller size. A single image over budget can outweigh the entire rest of the page.',
            selector: 'img',
          }),
        );
      }

      // --- reserved slot ----------------------------------------------------
      if (!img.hasDimensions && !img.hasAspect && !img.fillsParent) {
        findings.push(
          finding({
            severity: FAIL,
            probe: 'assets',
            id: 'no-reserved-slot',
            title: 'image reserves no space before it loads',
            detail: `${shortSrc}: no width/height attributes and no aspect-ratio`,
            fix:
              'Set width and height (or an aspect-ratio). Without a reserved slot the image pops in and shoves everything below it down, which is the single most common source of layout shift.',
            selector: 'img',
          }),
        );
      }
    }

    return findings;
  },
};
