---
name: web-quality-standards
description: "Use in repos with a quality.config.json (the wqg gate), or when asked about these web quality rules or a failing wqg probe: phone, Safari or locale layout breakage on client sites."
---

# Web quality standards

**Scope:** Non-negotiable quality rules for client and marketing websites, with the measured evidence behind each one and the fixes already proven not to work. Invoke only when working in a repo that has a `quality.config.json` (the web-quality-gate config), or when the user asks about these quality rules or the `wqg` gate (a failing wqg probe, why a layout breaks on a phone, in Safari or in another language under the gate). Pairs with the `wqg` gate, which measures these same rules in a real browser.

Every rule here came from a defect that shipped on a real client site. The
number in each rule is the measurement, not an opinion. The gate at
`github.com/dhamo-pk/web-quality-gate` asserts these in a real browser; this
document is how to avoid writing them in the first place, which is always
cheaper.

**Read the "already tried" notes.** Several rules record fixes that look
obviously right and are not. Retrying one costs a full diagnose-fix-measure
cycle to arrive back where someone already was.

## 0. The two things that make measurements lie

Before any of the specific rules, these invalidate whole categories of
checking, so they come first.

**The authored value is not what ships.** A translucent design token
composites over whatever is behind it. `--surface-alt: color-mix(... 78%,
transparent)` does not paint the colour you wrote; it paints that colour mixed
with the band underneath. Comparing authored values passes contrast pairs that
are invisible on screen. Always reason about the *composited* pixel.

**The browser lies about phone width.** Under mobile emulation with no
`<meta name="viewport" content="width=device-width">`, the engine applies a
980px virtual viewport and zooms out - so a page broken on every real phone
measures clean at "390px". Even with the tag, Chromium expands the visual
viewport to contain overflowing content, so comparing against
`window.innerWidth` compares the overflow against itself and always finds zero.
Measure against the width you *intend* to support.

## 1. Layout and overflow

**Nothing may exceed the viewport at 320px.** Not 375, not 390. 320 is the
narrowest phone still in real use and is where content-driven minimum widths
blow out.

**A flex or grid child defaults to `min-width: auto`, meaning "never narrower
than my content".** It will push its parent wide rather than yield. `min-w-0`
is load-bearing on any grid or flex child holding a long string, an icon row,
or a nowrap label.

> Measured: a nav needing 720px of labels in one locale against 587px in
> another pushed the adjacent controls **57px past the bar's right edge**.
> `min-w-0` let it yield; the width was then recovered from link padding and a
> small type step.
>
> **Already tried, rejected:** `overflow-hidden` on the nav. It stopped the
> overflow by clipping the last nav item - one visible bug traded for another.

**Never use `aspect-square` (or any `aspect-ratio`) on a grid cell whose height
is content-driven.** Aspect ratio ties width to height, and the height is set
by the tallest content the cell can hold. That height then acts as a **width
floor**, and the row overflows.

> Measured: a month grid needed **402px of cells inside a 332px container** at
> 390px. Saturday and Sunday rendered outside the card on the page background
> with their labels clipped mid-word - and because `overflow` was `visible`,
> there was no scrollbar, so those days were simply **unreachable**.
>
> The fix is a fixed height (`h-14`) plus `min-w-0`, applied to *every* cell
> kind in the grid so the rows stay aligned. The weekday header has no such
> content, so it sized independently and the columns drifted apart.

**Content painted outside a non-scrolling box is worse than a page that
scrolls.** A horizontal scrollbar is ugly; unreachable content is broken. When
you cannot avoid overflow, make the container scroll.

## 2. Stacked rows must share one origin

When a row of items stacks into a column on a phone, **every row must start at
the same x**. If each row is centred or sized on its own content, and the rows
differ in width - which they will, because labels differ per locale - each
settles at a different offset and the column reads as a staircase.

> Measured: four stat rows at 390px had inner widths 288/288/183/237px, so they
> began at **x=51/51/104/76**. The icons stepped visibly down the page.
>
> **Already tried, rejected (both fail identically):**
> - `justify-center` on each row - centres each row on its own content. This is
>   the bug.
> - `mx-auto w-fit` - sizes each row to its own content, then centres that.
>   Re-measured at the same x=51/51/104/76.
>
> The fix is full-width rows with a `flex-start` origin, so every row begins at
> the same x whatever the label says. Verified: all four then started at
> x=38.2 with icons at x=53.1. Desktop is unaffected, since each item is still
> centred in its own grid column.

## 3. Colour: pick the right scale

Three scales, not interchangeable. Using the wrong one is the most common way
a colour check passes on a real defect.

| Question | Scale | Threshold |
|---|---|---|
| Can I read this text? | WCAG ratio | 4.5:1, or 3:1 for large text |
| Can I see this control's edge? | WCAG ratio | 3:1 (WCAG 1.4.11) |
| Are these two large areas distinct? | **CIE L\*** | ΔL\* >= 3.0 |

**Never threshold on raw luminance.** It is heavily compressed near black, so
an identical-looking step measures ~12x smaller on a dark surface than a light
one, and no single threshold holds for both themes. L\* is perceptually
uniform, so one number works everywhere.

**Never draw an interactive control's border from the surface ramp.** Those
tokens are neighbours of the background by construction and land near 1:1.

> Measured: a border token drawn from the neutral surface ramp measured
> **1.02:1 and 1.27:1** against the bands it sat on. The outline was present in
> the DOM and invisible on screen, so a button looked bordered on some
> backgrounds and not others. Derived from the *text* ramp instead, it reached
> 3.47:1 and 4.75:1.

**Alternating bands need ΔL\* >= 3.0 after compositing.**

> Measured: a band pair at **ΔL\* 2.05** read as one continuous expanse on a dim
> panel in bright ambient light. Moving it to 4.5 made it clearly a separate
> band without reading as a stripe.

**Do not judge contrast for text over a photo, gradient or video from computed
styles.** The flat colour underneath is not what the text sits on. This needs a
pixel sample or a deliberate scrim.

## 4. Internationalisation

**A root font-size rule scales the layout grid, not just the type.** `rem`
resolves against the root, so a content column built from `rem` rescales with
it and re-centres.

> Measured: `html[lang|="ta"] { font-size: 93% }`, intended for running text,
> made a `max-w-6xl` column measure **1071px instead of 1152px**. The crest sat
> at x=119 against x=80, and every section and the footer shifted the same
> ~40px. Switching language made the whole page appear to jump.
>
> The fix is to restate the column width in **px** for that locale. px is
> correct here *precisely because* it is a layout grid rather than type: the
> measure should not track the locale's type scale. Apply it to every instance,
> not just the header - fixing the bar alone left it 40px out of step with the
> sections below, which is worse than a consistent shift.

**`rem` resolves against the root, never against an ancestor.** Setting
`font-size` on a `<header>` to fix its children does nothing if those children
use rem utilities. Size them explicitly.

**A font family set explicitly on an element beats an inherited one.** A
`--font-display` of a Latin-only face will not fall back to your script font
just because `body` sets one - the browser falls through *per glyph* to a
system font, and you get two typefaces side by side.

**Never `text-justify: inter-character` on a non-CJK script.** It splits glyphs
*inside* a word.

> Measured: in a narrow column the browser put one long Tamil word per line and
> stretched its letters across the measure. A whole page became a column of
> single stretched words on a phone.

**Line height tuned for Latin clips other scripts.** Tamil, Devanagari and
Arabic stack marks above and below the base glyph. `leading-[1.15]` clipped
ascenders; 1.45 gave them room.

**Test in the LONGEST locale.** A layout that fits in English is not a layout
that fits.

## 5. Safari and iOS

Safari's viewport is not a fixed box and its autoplay policy is not a fixed
rule. Both change under the user's control, so the failure is intermittent and
survives review.

**`100vh` on iOS excludes the browser chrome**, so a `100vh` hero is taller
than the visible area and its bottom sits under the address bar. Use `dvh`, or
`svh` for the smallest state.

**Safari refuses ALL autoplay in Low Power Mode** - even muted, even
`playsinline`. Attributes cannot fix this. Every autoplaying video needs a
`poster` so a blocked video still shows its first frame, and a visible play
affordance so the visitor can start it.

**Declare `color-scheme` on the root.** In dark appearance iOS darkens what CSS
does not paint - form fields, select menus, the canvas behind rubber-band
overscroll - so a light-only page picks up black edges after sunset. A site
with no art-directed dark theme should say `color-scheme: only light`.

**`position: sticky` with no inset never sticks in Safari.** It works in
Chromium, so it passes review and fails on the phone. Always give it an
explicit `top` or `bottom`.

**`backdrop-filter` needs `-webkit-` on older iOS**, and the fallback is *no*
blur rather than a weaker one - so text over a "frosted" panel can land on the
raw content behind it.

## 6. Images and media

**Ship WebP or AVIF.** Keep a legacy sibling only for a browser you actually
support.

**Never upscale.** No CSS recovers detail that is not in the file; it only
makes the softness bigger. If the source is too small, get a bigger source.

**Reserve the slot.** `width`+`height`, an `aspect-ratio`, or a positioned
parent that has its own size (which is what `next/image fill` gives you).
Without one the image pops in and shoves the page down - the most common
source of layout shift there is.

**Size for the device pixel ratio, then stop.** A 2x display needs twice the
CSS pixels. Beyond that the bytes download *and* the decode happens at the
larger size - the cost is paid twice.

## 7. Spacing rhythm

**The same structural gap must measure the same on every page.** This drift is
invisible page by page and only appears in aggregate.

> Measured: the hero-to-content gap had drifted into **four values - 80px on
> nine pages, 48px on two, 50px on one, 40px on one**. Nobody chose that. Each
> page had reached for a `density="compact"` or `!py-10` override to control a
> short section's *overall weight*, and shrinking the top was collateral.
>
> The fix is a dedicated prop for the band under the page chrome, independent
> of density - because density exists to keep a short section's BOTTOM tight,
> and a page should not have to trade away its hero clearance to get it. The
> two pages carrying `!py-10` actually meant `!pb-10`.

## 8. React and framework

**Prefer `useSyncExternalStore` over `useState` in an effect** for anything
derived from an external source - localStorage, matchMedia, a subscription. The
effect version renders once with the wrong value and again with the right one,
which is a visible flash, and trips `react-hooks/set-state-in-effect`.

State set from inside a callback the effect *registers* (a scroll handler, an
observer, a timer) is ordinary correct React. The anti-pattern is the
synchronous write in the effect body.

**Compute the year; never hardcode it.** In a *server* component
`new Date().getFullYear()` causes no hydration mismatch - the value is rendered
on the server and never re-evaluated in the browser. Staleness is the real
risk.

**A shared link needs its own page.** A messaging app builds its preview from
the page it fetches, so a query parameter on a shared route means every link
arrives looking like the same generic site link.

## 9. Accessibility floor

- `alt=""` is *correct* for a decorative image. A **missing** `alt` makes the
  reader announce the filename.
- A placeholder is not a label. It vanishes when the field has content.
- Icon-only controls need `aria-label` or an SVG `<title>`.
- A positive `tabindex` pulls the element ahead of everything else and breaks
  the tab order. Use `0` and fix the DOM order.
- If you set `outline: none`, put a `:focus-visible` ring back.
- WCAG 2.5.8 (AA) is the 24px rule, measured **centre to centre**: can a thumb
  land on the wrong control? 44px is AAA comfort, not a defect.

## 10. Copy

**No em dashes or en dashes in anything that ships** - code, copy, comments,
commit messages. Use a hyphen or restructure. An em-dash search misses en
dashes; they are a different character.

## Running the gate

```bash
# static rules only, no browser - fast enough for pre-commit
curl -fsSL https://raw.githubusercontent.com/dhamo-pk/web-quality-gate/main/bootstrap.sh | bash -s -- --fast

# full run against a production build - pre-push
curl -fsSL https://raw.githubusercontent.com/dhamo-pk/web-quality-gate/main/bootstrap.sh | bash
```

Probe a **production build**, not a dev server: the same matrix measured 119
minutes against `next dev` versus a couple of minutes against a built server,
and dev ships unminified CSS and unoptimised assets that no visitor receives.

Exit **2** means the gate could not run. That is never a pass.
