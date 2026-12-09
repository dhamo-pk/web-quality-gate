/**
 * Colour maths shared by every probe that reasons about painted pixels.
 *
 * Three separate scales appear here and they are NOT interchangeable. Picking
 * the wrong one is the single most common way a colour assertion silently
 * passes on a defect:
 *
 *   relLum()  - WCAG relative luminance. Use ONLY as an input to ratio().
 *               Never threshold on it directly: it is heavily compressed near
 *               black, so a step that looks identical to the eye measures
 *               ~12x smaller on a dark surface than on a light one, and no
 *               single luminance threshold can hold for both.
 *
 *   lstar()   - CIE L*, 0 (black) to 100 (white). Perceptually uniform, so
 *               one threshold works at every point on the ramp. Use for
 *               LARGE ADJACENT FILLS: alternating section bands, a card
 *               against the band behind it, a hover state against its rest
 *               state.
 *
 *   ratio()   - WCAG contrast ratio, 1:1 to 21:1. Tuned for a FOREGROUND
 *               against a BACKGROUND - text, icons, and the boundary of an
 *               interactive control. Use for legibility, never for whether
 *               two big blocks look like different blocks.
 *
 * Rule of thumb: "can I read this?" -> ratio(). "are these two areas
 * distinct?" -> lstar().
 */

/** WCAG relative luminance. Input [r,g,b] in 0-255. */
export const relLum = ([r, g, b]) => {
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};

/** CIE L*, 0-100. Perceptually uniform, unlike raw luminance. */
export const lstar = (rgb) => {
  const y = relLum(rgb);
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
};

/** WCAG contrast ratio between two opaque colours. Order-independent. */
export const ratio = (a, b) => {
  const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/**
 * Parse any colour notation a browser may serialise a computed style into.
 *
 * Chromium returns `color(srgb r g b / a)` with 0-1 floats for anything
 * authored via color-mix() or a wide-gamut space, and `rgba()` with 0-255
 * ints otherwise. WebKit adds `color(display-p3 ...)`. Matching only rgba()
 * yields null for the modern notations, and a null that is silently treated
 * as "transparent" makes every element composite down to the page backdrop -
 * which reports a fake ZERO delta and turns a real defect into a pass.
 *
 * Returns { rgb: [r,g,b] 0-255, a: 0-1 } or null if genuinely unparseable.
 */
export function parseColor(css) {
  if (!css) return null;
  const s = String(css).trim();

  if (/^transparent$/i.test(s)) return { rgb: [0, 0, 0], a: 0 };

  // color(srgb ...) and color(display-p3 ...) - components are 0-1 floats.
  // p3 is treated as srgb here: the probes compare relative lightness, and
  // the gamut difference is far below every threshold we assert on.
  let m = s.match(/color\(\s*(?:srgb|display-p3|srgb-linear)\s+([^)]+)\)/i);
  if (m) {
    const p = m[1].split(/[\s/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.slice(0, 3).some(Number.isNaN)) return null;
    return { rgb: p.slice(0, 3).map((v) => v * 255), a: p.length > 3 ? p[3] : 1 };
  }

  // rgb()/rgba(), both comma and space separated. Alpha may be a percentage.
  m = s.match(/rgba?\(([^)]+)\)/i);
  if (m) {
    const parts = m[1].split(/[,\s/]+/).filter(Boolean);
    const p = parts.map((v) => (v.endsWith('%') ? parseFloat(v) / 100 : Number(v)));
    if (p.length < 3 || p.slice(0, 3).some(Number.isNaN)) return null;
    return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
  }

  // #rgb / #rrggbb / #rrggbbaa
  m = s.match(/^#([0-9a-f]{3,8})$/i);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return { rgb: [n(0), n(2), n(4)], a: h.length === 8 ? n(6) / 255 : 1 };
  }

  return null;
}

/**
 * Flatten a possibly-translucent colour onto an opaque backdrop.
 *
 * Design tokens are routinely authored with alpha so a decorative layer shows
 * through. The authored value is therefore NOT what ships - the painted pixel
 * is the composite. Asserting on the authored value is how a band that looks
 * flat on screen passes a contrast test.
 */
export function composite(css, backdrop) {
  const c = parseColor(css);
  if (!c) return null;
  if (c.a === 0) return backdrop;
  if (c.a >= 1) return c.rgb.map(Math.round);
  return [0, 1, 2].map((i) => Math.round(c.rgb[i] * c.a + backdrop[i] * (1 - c.a)));
}

/**
 * Walk up the ancestor chain compositing every background until an opaque one
 * is reached, so a translucent element resolves to the pixel a visitor sees.
 *
 * `stack` is an array ordered CHILD FIRST, each entry the computed
 * background-color string. `pageBackdrop` is the final opaque fallback
 * (normally the composited <body> background over white).
 */
export function flattenStack(stack, pageBackdrop = [255, 255, 255]) {
  // Find the first fully opaque layer, walking outward from the child; every
  // layer beyond it is hidden and must not influence the result.
  let base = pageBackdrop;
  const above = [];
  for (const css of stack) {
    const c = parseColor(css);
    if (!c || c.a === 0) continue;
    above.push(css);
    if (c.a >= 1) {
      base = c.rgb.map(Math.round);
      above.pop();
      break;
    }
  }
  // Composite the translucent layers back down onto that base, outermost
  // first, so the child lands on top.
  let out = base;
  for (let i = above.length - 1; i >= 0; i--) out = composite(above[i], out) ?? out;
  return out;
}

export const fmtRgb = (rgb) => `rgb(${rgb.map(Math.round).join(' ')})`;
