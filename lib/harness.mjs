/**
 * Browser harness.
 *
 * The probe matrix multiplies: routes x locales x viewports x engines x
 * schemes. A real site (15 routes, 3 locales, 4 viewports, 2 engines) is 360
 * page loads. If every probe loaded its own pages that would be 360 PER
 * PROBE, and a thirteen-probe suite would take half an hour.
 *
 * So the harness owns the loop. It loads each combination once, then offers
 * that single live page to every probe that asked for it. Probes are pure
 * functions of (page, context) -> findings; they never launch a browser, never
 * navigate, and never close anything.
 *
 * Consequence a probe author must respect: a page is SHARED. A probe may read
 * freely, but any mutation (scrolling, clicking, injecting nodes, changing
 * styles) is visible to every probe that runs after it on the same page.
 * Mutating probes declare `mutates: true` and are run last, in isolation.
 */
/*
  Playwright is a PEER dependency, imported lazily.

  The gate runs inside a project that already has it; installing a second copy
  here would risk a version skew against the browsers that project downloaded.
  Lazy import also keeps `--fast` (static gates) and `--list` working in a
  project with no browser tooling at all, which is the difference between a
  usable pre-commit hook and one that cannot load.
*/
let ENGINES = null;
async function engines(root = process.cwd()) {
  if (ENGINES) return ENGINES;

  /*
    Resolve from the TARGET PROJECT, not from this file.

    A bare `import('playwright')` resolves relative to the importing module -
    i.e. the gate's own directory - so a gate installed outside the project
    (a sibling folder, a submodule, a global clone) never sees the project's
    copy and reports "not installed" on a project that plainly has it.
    createRequire re-bases resolution on the project root, which is what a
    peer dependency actually means. Falls back to the gate's own resolution
    so a local `npm i` here still works.
  */
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const path = await import('node:path');

  const tries = [
    () => createRequire(path.join(root, 'noop.js')).resolve('playwright'),
    () => createRequire(import.meta.url).resolve('playwright'),
  ];

  for (const resolve of tries) {
    try {
      const mod = await import(pathToFileURL(resolve()).href);
      /*
        playwright is CommonJS. Importing it by file URL puts the whole
        module.exports on `default`, so the browser launchers are NOT named
        exports and `mod.chromium` is undefined. Reading the named exports
        alone yields a launcher map of undefineds, which surfaces as "unknown
        engine" and - far worse - an empty run reported as all clear.
      */
      const pw = mod.default ?? mod;
      if (!pw?.chromium) continue;
      ENGINES = { chromium: pw.chromium, webkit: pw.webkit, firefox: pw.firefox };
      return ENGINES;
    } catch { /* try the next resolution root */ }
  }

  throw new Error(
    `playwright is not installed in ${root}\n` +
    '    npm i -D playwright && npx playwright install chromium webkit',
  );
}

/** Build the full list of page-load combinations from config. */
export function expandTargets(cfg, { engines, viewports } = {}) {
  const out = [];
  for (const engine of engines ?? cfg.engines) {
    for (const scheme of cfg.colorSchemes) {
      for (const vp of viewports ?? cfg.viewports) {
        for (const locale of cfg.locales) {
          for (const route of cfg.routes) {
            out.push({ engine, scheme, viewport: vp, locale, route });
          }
        }
      }
    }
  }
  return out;
}

/** Join baseUrl + locale prefix + route into a URL, avoiding double slashes. */
export function urlFor(cfg, { locale, route }) {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const loc = locale ? `/${locale.replace(/^\/+|\/+$/g, '')}` : '';
  const r = route === '/' ? '' : `/${route.replace(/^\/+/, '')}`;
  return `${base}${loc}${r}` || `${base}/`;
}

/**
 * Wait for the page to be worth measuring.
 *
 * Deliberately NOT `networkidle`: a site with analytics beacons, a live chat
 * widget, or any long-poll never reaches it and the probe times out on a
 * perfectly healthy page. Instead: DOM ready, then fonts settled, then a
 * short beat for entrance animations to land.
 *
 * Fonts matter more than they look. Measuring while a fallback face is still
 * showing reports the FALLBACK's metrics - so a font-size or alignment probe
 * would assert against text the visitor never sees, and a webfont that
 * changes the line count would slip through.
 */
export async function settle(page, { animationMs = 350 } = {}) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
  } catch { /* fall through and measure whatever rendered */ }

  try {
    await page.evaluate(() => document.fonts?.ready);
  } catch { /* Safari older builds, or no webfonts */ }

  /*
    Wait for in-viewport images to finish decoding.

    naturalWidth reads 0 before load and can report an intermediate size for a
    progressive image, so an asset probe reading too early reports a large hero
    as an upscaled small one. Bounded: a lazy image below the fold legitimately
    never loads, so this waits only for those already requested and gives up
    rather than hanging on a broken URL.
  */
  try {
    await page.evaluate(async () => {
      const pending = [...document.images]
        .filter((i) => !i.complete && i.loading !== 'lazy')
        .map(
          (i) =>
            new Promise((res) => {
              i.addEventListener('load', res, { once: true });
              i.addEventListener('error', res, { once: true });
            }),
        );
      await Promise.race([
        Promise.all(pending),
        new Promise((res) => setTimeout(res, 3000)),
      ]);
    });
  } catch { /* navigation raced us; measure what rendered */ }

  // Let entrance/reveal animations finish. Sites commonly fade sections in on
  // scroll; measuring mid-transition reports an opacity or transform that is
  // not the resting state.
  await page.waitForTimeout(animationMs);
}

/**
 * Reveal content that only renders once scrolled into view.
 *
 * IntersectionObserver-gated sections are the norm on marketing sites. A probe
 * that only ever sees the first viewport measures an empty page and reports a
 * clean pass on a broken one. This scrolls to the bottom in steps, then
 * returns to the top so geometry is measured from a stable origin.
 *
 * MUTATES the page. Only the harness calls it, once, before probes run.
 */
export async function revealAll(page) {
  await page.evaluate(async () => {
    const step = window.innerHeight * 0.8;
    const max = document.body.scrollHeight;
    for (let y = 0; y < max; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
    }
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 120));
  });
  await page.waitForTimeout(200);
}

/**
 * Run browser probes across the matrix.
 *
 * @param {object} cfg
 * @param {Array}  probes  each { name, mutates?, viewports?, engines?, run(page, ctx) }
 * @param {object} opts    { onProgress }
 */
export async function runBrowserProbes(cfg, probes, { onProgress } = {}) {
  const findings = [];
  const errors = [];
  /*
    Count what actually ran. A suite that executed ZERO probes must never
    report "all clear": a missing browser binary, an unknown engine name, or a
    viewport filter that matches nothing all produce an empty findings array,
    which is indistinguishable from a clean site unless the run is counted.
    This is the single most dangerous failure mode a gate can have.
  */
  let executed = 0;

  // Only launch engines some probe actually wants.
  const wanted = new Set();
  for (const p of probes) for (const e of p.engines ?? cfg.engines) wanted.add(e);

  const AVAILABLE = await engines(cfg.__root);

  for (const engineName of cfg.engines.filter((e) => wanted.has(e))) {
    const launcher = AVAILABLE[engineName];
    if (!launcher) {
      errors.push(`unknown engine "${engineName}"`);
      continue;
    }

    let browser;
    try {
      browser = await launcher.launch();
    } catch (e) {
      // A missing WebKit binary must not silently skip Safari coverage: that
      // is precisely the engine the suite exists to cover.
      errors.push(
        `could not launch ${engineName}: ${String(e.message).split('\n')[0]}\n` +
        `    run: npx playwright install ${engineName}`,
      );
      continue;
    }

    const targets = expandTargets(cfg, { engines: [engineName] });

    /* One target = one page load, probed by everything that applies to it. */
    const runTarget = async (t) => {
      const applicable = probes.filter(
        (p) =>
          (p.engines ?? cfg.engines).includes(engineName) &&
          (!p.viewports || p.viewports.includes(t.viewport.name)),
      );
      if (!applicable.length) return;

      const ctx = await browser.newContext({
        colorScheme: t.scheme,
        viewport: { width: t.viewport.width, height: t.viewport.height },
        deviceScaleFactor: 2,
        // A real phone reports touch; layouts branch on hover/pointer media
        // queries, and a desktop-shaped context would measure the wrong branch.
        hasTouch: t.viewport.width < 900,
        isMobile: t.viewport.width < 900 && engineName !== 'firefox',
        reducedMotion: 'no-preference',
      });

      const page = await ctx.newPage();
      const consoleErrors = [];
      page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
      page.on('pageerror', (e) => consoleErrors.push(String(e.message)));

      const url = urlFor(cfg, t);
      const base = {
        route: t.route,
        locale: t.locale || null,
        viewport: t.viewport.name,
        engine: engineName,
        scheme: t.scheme,
        url,
        cfg,
        consoleErrors,
      };

      try {
        const res = await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
        await settle(page);

        /*
          Do NOT assert on res.status() alone. A localised site answers the
          unprefixed URL with a 307 to the resolved locale, so the first
          response is a redirect rather than the page. Check that a <main>
          actually rendered instead - that is the real "did this page work".
        */
        const hasMain = await page.locator('main').count();
        if (!hasMain) {
          const status = res?.status() ?? 0;
          findings.push({
            ...base,
            severity: 'fail', probe: 'load', id: 'no-main',
            title: 'page rendered no <main> landmark',
            detail: `HTTP ${status} at ${url}`,
            fix: 'Check the route exists and the layout renders a <main>. Every probe below is skipped for this page.',
            selector: null, cfg: undefined, consoleErrors: undefined,
          });
          await ctx.close();
          return;
        }

        await revealAll(page);

        const readOnly = applicable.filter((p) => !p.mutates);
        const mutating = applicable.filter((p) => p.mutates);

        for (const p of [...readOnly, ...mutating]) {
          try {
            const out = await p.run(page, base);
            executed += 1;
            /*
              Merge context WITHOUT letting the probe's nulls erase it.

              finding() defaults route/viewport/engine to null, so a plain
              `{...base, ...f}` overwrites the harness's real values with those
              nulls and every finding reports "seen at " with nothing after it.
              Only take a probe's value when it actually set one.
            */
            if (out?.length) {
              findings.push(
                ...out.map((f) => {
                  const merged = { ...base, ...f };
                  for (const k of ['route', 'locale', 'viewport', 'engine', 'scheme']) {
                    if (f[k] === null || f[k] === undefined) merged[k] = base[k];
                  }
                  // cfg is only for the probe's own use; carrying the whole
                  // config into every finding bloats the JSON artefact.
                  delete merged.cfg;
                  delete merged.consoleErrors;
                  return merged;
                }),
              );
            }
          } catch (e) {
            errors.push(`${p.name} threw on ${url} [${engineName}/${t.viewport.name}]: ${String(e.message).split('\n')[0]}`);
          }
          onProgress?.({ probe: p.name, ...t });
        }
      } catch (e) {
        findings.push({
          ...base,
          severity: 'fail', probe: 'load', id: 'load-failed',
          title: 'page failed to load',
          detail: String(e.message).split('\n')[0].slice(0, 160),
          fix: 'Is the server running and the route valid?',
          selector: null, cfg: undefined, consoleErrors: undefined,
        });
      } finally {
        await ctx.close().catch(() => {});
      }
    };

    /*
      Worker pool over the targets.

      Every target is an independent page load, so serial execution spends
      nearly all its wall clock idle on network and render waits. A shared
      cursor with N workers keeps N contexts busy without building a promise
      array the size of the whole matrix.
    */
    let cursor = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(cfg.concurrency ?? 4, targets.length)) },
      async () => {
        while (cursor < targets.length) {
          const t = targets[cursor++];
          try {
            await runTarget(t);
          } catch (e) {
            errors.push(`target ${urlFor(cfg, t)} failed: ${String(e.message).split('\n')[0]}`);
          }
        }
      },
    );
    await Promise.all(workers);

    await browser.close().catch(() => {});
  }

  /*
    Cross-page conclusions.

    Some defects only exist BETWEEN pages: a type scale that drifts, a locale
    whose layout grid is a different width, a structural gap that varies from
    one route to the next. None can be seen from a single page, so a probe may
    accumulate state and define summarise() to draw the conclusion once the
    whole matrix has run.
  */
  for (const p of probes) {
    if (typeof p.summarise !== 'function') continue;
    try {
      const out = p.summarise(cfg);
      if (out?.length) findings.push(...out);
    } catch (e) {
      errors.push(`${p.name}.summarise threw: ${String(e.message).split('\n')[0]}`);
    }
  }

  if (probes.length && executed === 0) {
    errors.push(
      'no probe executed - every browser probe was skipped. ' +
      'This is NOT a pass: check the engine names, viewport filters and route list in your config.',
    );
  }

  return { findings, errors, executed };
}
