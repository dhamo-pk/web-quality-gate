/**
 * Performance budgets: page weight, layout shift, and paint timing.
 *
 * Two honest limitations, stated up front because a performance number
 * presented without them is misleading:
 *
 * 1. THIS IS LAB DATA, NOT FIELD DATA. It measures one load, on this machine,
 *    over localhost, with a warm server and no network latency. Real visitors
 *    are slower - often much slower. So the useful signal here is a REGRESSION
 *    or a gross violation (a 3 MB page, a hero that shifts the layout), not a
 *    precise LCP figure to quote at anyone.
 *
 * 2. THE MACHINE IS BUSY. The harness runs several browser contexts in
 *    parallel, so timing measurements compete for CPU. Byte counts and layout
 *    shift are unaffected by that and are the trustworthy numbers; paint
 *    timings carry more noise and are reported at a lower severity because of
 *    it.
 *
 * Given that, the budgets here are deliberately generous. A page that busts a
 * generous budget on a fast local machine is unambiguously too heavy.
 */
import { finding, FAIL, WARN, INFO } from '../lib/report.mjs';

export default {
  name: 'perf',
  // Weight is what it is; measuring at every viewport multiplies noise without
  // adding a defect class. Phone is the one that matters for weight.
  viewports: ['phone-390'],
  engines: ['chromium'],

  async run(page, ctx) {
    const { pageWeightKB, cls, lcp } = ctx.cfg.thresholds;

    const data = await page.evaluate(async () => {
      /*
        Layout shift. Buffered entries are read rather than observed live,
        because by the time a probe runs the shifts have already happened and a
        fresh observer would report zero on a page that visibly jumped.

        Shifts with recentInput are excluded by the spec's own definition: a
        layout change the user asked for by clicking is not "unexpected".
      */
      let clsScore = 0;
      try {
        const entries = performance.getEntriesByType('layout-shift') ?? [];
        for (const e of entries) if (!e.hadRecentInput) clsScore += e.value;
      } catch { /* not supported in this engine */ }

      /*
        LCP is only delivered to a PerformanceObserver with buffered:true; it
        is not in the standard entry buffer that getEntriesByType reads, so
        that call returns nothing and the metric silently reports as unknown.
        The observer is drained synchronously here since the paint has already
        happened by the time a probe runs.
      */
      const lcpEntry = await new Promise((resolve) => {
        let last = null;
        try {
          const po = new PerformanceObserver((list) => {
            last = list.getEntries().at(-1) ?? last;
          });
          po.observe({ type: 'largest-contentful-paint', buffered: true });
          // One task is enough for buffered entries to be delivered.
          setTimeout(() => {
            po.disconnect();
            resolve(last);
          }, 60);
        } catch {
          resolve(null);
        }
      });
      const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0];
      const nav = performance.getEntriesByType('navigation')[0];

      // Bytes, grouped by kind so the report says WHAT is heavy, not just that
      // something is.
      const byType = {};
      let total = 0;
      for (const r of performance.getEntriesByType('resource')) {
        const size = r.transferSize || 0;
        total += size;
        let kind = r.initiatorType || 'other';
        if (/\.(woff2?|ttf|otf)(\?|$)/i.test(r.name)) kind = 'font';
        else if (/\.(png|jpe?g|webp|avif|gif|svg)(\?|$)/i.test(r.name)) kind = 'image';
        else if (/\.js(\?|$)/i.test(r.name) || kind === 'script') kind = 'script';
        else if (/\.css(\?|$)/i.test(r.name) || kind === 'link') kind = 'css';
        byType[kind] = (byType[kind] ?? 0) + size;
      }
      if (nav?.transferSize) {
        total += nav.transferSize;
        byType.document = (byType.document ?? 0) + nav.transferSize;
      }

      return {
        cls: Math.round(clsScore * 1000) / 1000,
        lcp: lcpEntry ? Math.round(lcpEntry.startTime) : null,
        lcpElement: lcpEntry?.element?.tagName?.toLowerCase() ?? null,
        lcpUrl: lcpEntry?.url ? lcpEntry.url.slice(-60) : null,
        fcp: fcpEntry ? Math.round(fcpEntry.startTime) : null,
        totalKB: Math.round(total / 1024),
        byType: Object.fromEntries(
          Object.entries(byType).map(([k, v]) => [k, Math.round(v / 1024)]),
        ),
        resourceCount: performance.getEntriesByType('resource').length,
      };
    });

    const findings = [];

    // --- page weight (trustworthy) ---------------------------------------
    if (data.totalKB > pageWeightKB) {
      const breakdown = Object.entries(data.byType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, v]) => `${k} ${v} KB`)
        .join(', ');
      findings.push(
        finding({
          severity: FAIL,
          probe: 'perf',
          id: 'page-too-heavy',
          title: `page transfers ${data.totalKB} KB, over the ${pageWeightKB} KB budget`,
          detail: `${breakdown} across ${data.resourceCount} requests`,
          fix: 'Start with the largest category. An oversized hero image is usually most of it - see the assets probe for which ones.',
          selector: 'html',
        }),
      );
    }

    // --- layout shift (trustworthy) --------------------------------------
    if (data.cls > cls) {
      findings.push(
        finding({
          severity: FAIL,
          probe: 'perf',
          id: 'layout-shift',
          title: `cumulative layout shift is ${data.cls}, over the ${cls} budget`,
          detail: 'content moved after it was first painted',
          fix:
            'Almost always an image or embed with no reserved slot, or a webfont swapping to different metrics. ' +
            'Give media explicit dimensions and use font-display with a metrics-matched fallback.',
          selector: 'html',
        }),
      );
    }

    // --- paint timing (noisy: reported, not enforced) ---------------------
    if (data.lcp !== null && data.lcp > lcp) {
      findings.push(
        finding({
          severity: WARN,
          probe: 'perf',
          id: 'slow-lcp',
          title: `largest contentful paint at ${data.lcp}ms, over the ${lcp}ms budget`,
          detail:
            `LCP element <${data.lcpElement ?? '?'}>` +
            (data.lcpUrl ? ` ${data.lcpUrl}` : '') +
            '  (lab measurement on a busy machine over localhost - a real visitor is slower)',
          fix:
            'Preload the LCP image and stop it being lazy. Treat the number as a regression signal rather than a field figure: this is one load on this machine with no network latency.',
          selector: data.lcpElement ?? 'html',
        }),
      );
    }

    // Always emit the numbers at INFO so a run can be compared against the
    // previous one. A budget that is never approached is worth knowing about
    // too - it may simply be set too loose to catch anything.
    findings.push(
      finding({
        severity: INFO,
        probe: 'perf',
        id: 'measurements',
        title: `${data.totalKB} KB, CLS ${data.cls}, LCP ${data.lcp ?? '?'}ms, FCP ${data.fcp ?? '?'}ms`,
        detail: Object.entries(data.byType).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' / ') + ' KB',
        fix: '',
        selector: 'html',
      }),
    );

    return findings;
  },
};
