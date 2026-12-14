# web-quality-gate

Measured quality checks for client and marketing sites.

Every threshold here was arrived at by measuring a real defect that shipped,
not by taste. The comments say which one. This exists because the defects that
actually reach a client are almost never logic bugs a unit test would catch -
they are geometry and colour facts about painted pixels, found by a human
squinting at a phone.

## The model

GitHub is the single source of truth. Projects **reference** the gate, they do
not vendor it. Nothing is added to a project's dependencies or lockfile; a
project only needs its own `quality.config.json`.

```bash
# from any project root, no install required
curl -fsSL https://raw.githubusercontent.com/dhamo-pk/web-quality-gate/main/bootstrap.sh | bash
```

The gate clones itself into `~/.cache/web-quality-gate` and runs from there.
Every later run reuses that cache and pulls the latest `main`, so improving a
check once improves it for every project at once.

## Two speeds

| Command | What runs | Time | Where it belongs |
|---|---|---|---|
| `wqg --fast` | static gates only, no browser | < 1s | pre-commit |
| `wqg` | static gates + browser probes | ~1-2 min | pre-push / CI |

Exit codes: **0** clean, **1** findings, **2** the gate could not run.

Exit 2 is deliberately distinct. "The suite could not run" is not "the site is
fine", and a gate that reports a pass when it checked nothing is worse than no
gate at all.

## Probes

Browser probes measure the real painted result, in Chromium and WebKit.

| Probe | Asserts | The defect it came from |
|---|---|---|
| `overflow` | no horizontal scroll; nothing painted outside a non-scrolling box | a month grid needed 402px of cells inside a 332px container at 390px, so Saturday and Sunday rendered on the page background with no scrollbar to reach them |
| `alignment` | stacked rows share one left edge | four stat rows on a 390px phone began at x=51/51/104/76 and read as a staircase |
| `bands` | adjacent sections differ by >= 3.0 CIE L*; no run of 3+ identical | a band pair at dL* 2.05 read as one continuous expanse on a dim panel |
| `typography` | one type scale; no locale rescaling the layout grid; script has its glyphs | a 93% root font-size meant for running text moved the whole page 40px right |
| `rhythm` | the same structural gap measures the same on every page | the hero-to-content gap had drifted to 80/48/50/40px across the site |
| `contrast` | WCAG 4.5:1 text, 3:1 control boundaries | a border token from the surface ramp measured 1.02:1 - in the DOM, invisible on screen |
| `safari` | color-scheme, dvh, sticky insets, autoplay fallback | Safari refuses all autoplay in Low Power Mode, so a hero loop with no poster is a blank rectangle |
| `tap-targets` | WCAG 2.5.8 (AA), measured centre to centre | - |
| `seo` | per-page title/description/canonical/OG, one h1, no level skips | every route declared the homepage as its canonical |
| `a11y` | landmarks, alt, labels, focus, tab order | - |
| `assets` | WebP/AVIF, no upscaling, reserved slots, weight | a 400x356 PNG at 128 KB delivered into a 10x10 box |
| `perf` | page weight, CLS, LCP | - |

Run one: `wqg -p overflow`. List them all: `wqg --list`.

A full matrix on a real site - 15 routes, 3 locales, 4 viewports, 2 engines,
10 probes - takes about 2 minutes.

## The standards themselves

`skill/SKILL.md` is the rulebook: every rule with the measurement behind it,
and the fixes already proven **not** to work. Install it as a Claude Code skill
so the defect is avoided rather than caught. Claude Code reads skills from
`~/.claude/skills/`:

```bash
ln -s ~/Projects/web-quality-gate/skill ~/.claude/skills/web-quality-standards
# or, without a local clone, from the bootstrap cache:
ln -s ~/.cache/web-quality-gate/skill ~/.claude/skills/web-quality-standards
```

The skill fires only in repos with a `quality.config.json`, or when you ask
about these rules or the gate. The Command Center lists it as a global skill;
this repo is its single source, so edit it here, never a copy.

Read the "already tried" notes before fixing anything. Several rules record
remedies that look obviously right and are not - `overflow-hidden` on an
overflowing nav, `mx-auto w-fit` for a staircase - and retrying one costs a
full diagnose-fix-measure cycle to arrive back where someone already was.

## Config

`quality.config.json` in the project root:

```json
{
  "baseUrl": "http://localhost:3000",
  "startCommand": "npm run build && npm start",
  "routes": ["/", "/about", "/contact"],
  "locales": ["en", "da"],
  "colorSchemes": ["light"],
  "selectors": { "bandContainer": "main" }
}
```

Probe a **production build**, not a dev server. A dev server compiles each
route on first request: the same matrix measured 119 minutes against
`next dev` versus a couple of minutes against a built server. Dev also ships
development warnings, unminified CSS and unoptimised assets, so the perf and
asset probes would measure a build no visitor ever receives.

### Waivers

Every waiver must carry a reason. A waiver without one is a config error, not
a silent pass - the point is that the next reader can tell an accepted
trade-off from a forgotten one.

```json
"waivers": [
  { "probe": "overflow", "route": "/map",
    "reason": "Third-party map embed sets its own width; vendor iframe, not ours." }
]
```

## Measurement traps this tool exists to avoid

**The authored value is not what ships.** Surface tokens are routinely
translucent so a decorative layer shows through, so the painted pixel is a
composite over whatever is behind it. Reading `background-color` and comparing
the strings passes a band pair that is invisible on screen.

**The browser lies about phone width.** With mobile emulation and no
`<meta name="viewport">`, the engine applies a 980px virtual viewport and zooms
out - so a 390px probe measures a 980px page and a site broken on every real
phone reports clean. Even with the tag, Chromium expands the visual viewport to
contain overflowing content, so comparing against `window.innerWidth` compares
the overflow against itself and always finds zero. Probes measure against the
**configured** width instead.

**A gate that checked nothing reports "all clear".** The most dangerous failure
mode. It happened twice during development:
- A CommonJS import returned an empty launcher map, so zero probes ran (0.3s, "all clear").
- A probe called a Node-scope import inside `page.evaluate`, so it threw on every page that had a bordered control, while other pages still produced findings.

The gate counts what actually executed and exits 2 (never a pass) when nothing ran or a probe keeps throwing.

**`naturalWidth` is unreliable for responsive images.** A hero whose file is
genuinely 1672px wide reported 627 (verified with `file` against the source on
disk). Never conclude "upscaled" or "oversized" from a candidate-set image.

**Pick the right colour scale.**
- WCAG contrast ratio for foreground on background (text, control borders).
- CIE L* for two large adjacent fills (alternating bands).
- Never raw luminance: it is compressed near black, so a single threshold misjudges dark pairs.

(Recorded 2026-10-04 from session notes made while gating the Copenhagen Tamil Sangam site.)

## Adding a probe

Drop a file in `probes/`. The runner discovers it; no registration.

```js
export default {
  name: 'my-probe',
  viewports: ['phone-390'],   // optional; omit to run at all
  engines: ['chromium'],      // optional; omit to run in all
  async run(page, ctx) {
    return [ /* finding objects */ ];
  },
};
```

A page is **shared** across probes for performance. Read freely; anything that
mutates (scrolling, clicking, injecting) must declare `mutates: true` so it
runs last, in isolation.
