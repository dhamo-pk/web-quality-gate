/**
 * SEO and document semantics.
 *
 * Everything here is checked per route, because the defect is almost always a
 * page that inherited the layout's metadata instead of describing itself. A
 * site where every page shares one title and one description is the normal
 * failure, and it is invisible in the browser - you only see it in a search
 * result or a link preview, which is to say after it matters.
 *
 * Cross-page duplication is drawn in summarise(), since one page cannot know
 * that another has the same title.
 */
import { finding, FAIL, WARN } from '../lib/report.mjs';

/** key -> Map(value -> [routes]) for duplicate detection. */
const seen = { title: new Map(), description: new Map(), canonical: new Map() };

const track = (bucket, value, where) => {
  if (!value) return;
  if (!bucket.has(value)) bucket.set(value, []);
  const list = bucket.get(value);
  if (list.length < 6) list.push(where);
};

export default {
  name: 'seo',
  // Metadata does not change with viewport, and heading order rarely does.
  viewports: ['desktop-1440'],
  engines: ['chromium'],

  async run(page, ctx) {
    const data = await page.evaluate(() => {
      const meta = (sel, attr = 'content') =>
        document.querySelector(sel)?.getAttribute(attr)?.trim() ?? null;

      const headings = [...document.querySelectorAll('main h1, main h2, main h3, main h4, main h5, main h6')]
        .filter((h) => {
          const cs = getComputedStyle(h);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && h.textContent.trim();
        })
        .map((h) => ({ level: Number(h.tagName[1]), text: h.textContent.trim().slice(0, 50) }));

      return {
        title: document.title?.trim() || null,
        description: meta('meta[name="description"]'),
        canonical: meta('link[rel="canonical"]', 'href'),
        robots: meta('meta[name="robots"]'),
        ogTitle: meta('meta[property="og:title"]'),
        ogDescription: meta('meta[property="og:description"]'),
        ogImage: meta('meta[property="og:image"]'),
        lang: document.documentElement.getAttribute('lang'),
        h1Count: document.querySelectorAll('main h1').length,
        headings,
        // Alternate language links, so a localised site can be checked for
        // telling search engines about its other locales.
        alternates: [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((l) =>
          l.getAttribute('hreflang'),
        ),
      };
    });

    const where = `${ctx.route}${ctx.locale ? ` [${ctx.locale}]` : ''}`;
    track(seen.title, data.title, where);
    track(seen.description, data.description, where);
    track(seen.canonical, data.canonical, where);

    const findings = [];
    const miss = (id, title, fix, severity = FAIL) =>
      findings.push(finding({ probe: 'seo', id, title, fix, severity, selector: 'head' }));

    if (!data.title) miss('no-title', 'page has no <title>', 'Every route needs its own title. It is the link text in a search result and the tab label.');
    else if (data.title.length > 60)
      findings.push(
        finding({
          severity: WARN, probe: 'seo', id: 'title-too-long',
          title: `title is ${data.title.length} characters`,
          detail: data.title,
          fix: 'Search results truncate around 60 characters, so anything past that is invisible where it matters most.',
          selector: 'head',
        }),
      );

    if (!data.description)
      miss('no-description', 'page has no meta description',
        'Without one the search engine invents a snippet from the page text, which is rarely the sentence you would have chosen.', WARN);
    else if (data.description.length > 160)
      findings.push(
        finding({
          severity: WARN, probe: 'seo', id: 'description-too-long',
          title: `meta description is ${data.description.length} characters`,
          detail: data.description.slice(0, 90) + '...',
          fix: 'Truncated around 160 characters in most results.',
          selector: 'head',
        }),
      );

    if (!data.canonical)
      miss('no-canonical', 'page has no canonical link',
        'A localised or parameterised site serves the same content at several URLs; without a canonical they compete with each other.', WARN);

    if (!data.lang)
      miss('no-lang', '<html> has no lang attribute',
        'Screen readers pick a pronunciation from it, and it is the signal a search engine uses to match a page to a searcher language.');

    if (!data.ogTitle || !data.ogImage)
      findings.push(
        finding({
          severity: WARN, probe: 'seo', id: 'incomplete-og',
          title: 'incomplete Open Graph metadata',
          detail: `og:title ${data.ogTitle ? 'ok' : 'MISSING'}, og:image ${data.ogImage ? 'ok' : 'MISSING'}, og:description ${data.ogDescription ? 'ok' : 'MISSING'}`,
          fix:
            'A messaging app builds its preview from these. Without them every link pasted into WhatsApp or Slack arrives looking like the same generic site link, whatever page it points at.',
          selector: 'head',
        }),
      );

    // --- headings ---------------------------------------------------------
    if (data.h1Count === 0)
      miss('no-h1', 'page has no <h1>', 'The h1 states what this page is. Assistive tech and search engines both lead with it.');
    else if (data.h1Count > 1)
      findings.push(
        finding({
          severity: WARN, probe: 'seo', id: 'multiple-h1',
          title: `page has ${data.h1Count} <h1> elements`,
          detail: data.headings.filter((h) => h.level === 1).map((h) => `"${h.text}"`).join(', '),
          fix: 'One h1 per page. Sections below it are h2.',
          selector: 'main h1',
        }),
      );

    /*
      Heading order. A jump from h2 straight to h4 leaves a hole in the
      document outline, which is how a screen-reader user navigates a long
      page. Only a SKIP is reported - going back up (h3 then h2) is a new
      section starting and is perfectly correct.
    */
    for (let i = 1; i < data.headings.length; i++) {
      const prev = data.headings[i - 1];
      const cur = data.headings[i];
      if (cur.level > prev.level + 1) {
        findings.push(
          finding({
            severity: WARN, probe: 'seo', id: 'heading-skip',
            title: `heading level jumps from h${prev.level} to h${cur.level}`,
            detail: `"${prev.text}" -> "${cur.text}"`,
            fix: 'Do not skip a level. The outline is how a screen-reader user navigates the page; a hole in it reads as a missing section.',
            selector: `h${cur.level}`,
          }),
        );
        break; // one per page is enough to make the point
      }
    }

    return findings;
  },

  summarise() {
    const findings = [];

    for (const [field, bucket] of Object.entries(seen)) {
      for (const [value, routes] of bucket) {
        if (routes.length < 2) continue;
        /*
          A canonical shared by several LOCALES of one route is correct - that
          is what a canonical is for. Only flag a value shared across genuinely
          different routes.
        */
        const distinctRoutes = new Set(routes.map((r) => r.split(' [')[0]));
        if (distinctRoutes.size < 2) continue;

        findings.push(
          finding({
            severity: field === 'canonical' ? FAIL : WARN,
            probe: 'seo',
            id: `duplicate-${field}`,
            title: `${distinctRoutes.size} different pages share the same ${field}`,
            detail: `"${String(value).slice(0, 70)}" on ${[...distinctRoutes].slice(0, 5).join(', ')}`,
            fix:
              field === 'canonical'
                ? 'A canonical pointing at another page tells search engines this page should not be indexed at all.'
                : 'Each page should describe itself. A shared title or description almost always means the route inherited the layout default instead of setting its own.',
            selector: 'head',
          }),
        );
      }
    }

    for (const b of Object.values(seen)) b.clear();
    return findings;
  },
};
