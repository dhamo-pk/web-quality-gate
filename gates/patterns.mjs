/**
 * Static source gates.
 *
 * These run in under a second with no browser and no server, which is what
 * makes them viable as a pre-COMMIT hook. They cannot see the painted result,
 * so they do not try: each rule bans a source pattern that has been *measured*
 * to cause a defect the browser probes then catch. Cheap early warning for
 * something expensive to find late.
 *
 * A rule earns its place only if it is nearly false-positive free. A noisy
 * static gate gets disabled, and a disabled gate catches nothing.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { finding, FAIL, WARN } from '../lib/report.mjs';

const SOURCE_EXT = new Set(['.tsx', '.jsx', '.ts', '.js', '.mjs', '.css', '.scss', '.html', '.json', '.md', '.mdx']);
const SKIP_DIR = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'out', 'coverage', '.cache', '.turbo', '.vercel']);

async function* walk(dir, root = dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.claude') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue;
      yield* walk(full, root);
    } else if (SOURCE_EXT.has(path.extname(e.name))) {
      yield { full, rel: path.relative(root, full) };
    }
  }
}

/**
 * Each rule: { id, severity, title, fix, test(line, file, ctx) -> bool|string }
 *
 * `files` narrows a rule to paths matching a regex. `skip` exempts paths -
 * used to keep a rule from firing on the very file that legitimately defines
 * the thing it bans (a design-token stylesheet is where raw hex belongs).
 */
const RULES = [
  {
    id: 'em-dash',
    severity: FAIL,
    title: 'em dash or en dash in shipped text',
    // Comments are excluded: they never reach the browser, and rewriting them
    // buries the real changes in a diff.
    files: /\.(json|tsx|jsx|ts|js|mdx?|html)$/,
    /*
      Comments are deliberately exempt, including JSDoc BLOCK comments.

      A comment never reaches the browser, so a dash in one is not a defect -
      and rewriting every one of them buries the real changes in a diff. An
      earlier version of this rule stripped only `//` and inline block
      comments, so it fired on every `* text` continuation line inside a JSDoc
      block: 114 findings on a real project, of which almost none were shipped
      text. A gate that noisy gets switched off, and a switched-off gate
      catches nothing.

      ctx.inComment is tracked by the walker across lines, because a block
      comment cannot be recognised from one line in isolation.
    */
    test: (line, _f, ctx) => {
      if (ctx.inComment) return false;
      const stripped = line
        .replace(/\/\/.*$/, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\*.*$/, '');
      return /[—–]/.test(stripped);
    },
    fix: 'Use a hyphen, or restructure with a comma, colon or full stop. Note an em-dash search misses en dashes - they are a different character.',
  },
  {
    id: 'aspect-square-in-grid',
    severity: WARN,
    title: 'aspect-square / aspect-ratio on a grid or flex child',
    files: /\.(tsx|jsx|html)$/,
    /*
      Only flag an aspect ratio whose WIDTH is not already pinned.

      `aspect-square w-full` is fine: width comes from the parent and height
      follows, which is the intended direction. The defect is the reverse -
      an aspect box in a grid or flex row where the content-driven HEIGHT
      becomes a width floor and pushes the row wide. A pinned width (w-full,
      w-[...], basis-*) or an explicit min-w-0 both rule that out.
    */
    test: (line) =>
      /\baspect-(square|\[|video)/.test(line) &&
      !/\bmin-w-0\b/.test(line) &&
      !/\bw-(full|screen|\[|\d)/.test(line) &&
      !/\bbasis-/.test(line),
    fix:
      'aspect-ratio ties width to height, and height is set by the tallest content the box can hold - that height then becomes a WIDTH floor and the row overflows. ' +
      'Use a fixed height plus min-w-0. Measured case: a month grid needed 402px of cells inside a 332px container at 390px.',
  },
  {
    id: 'hardcoded-year',
    severity: WARN,
    title: 'hardcoded calendar year',
    files: /\.(tsx|jsx|ts|js)$/,
    test: (line) => {
      if (/©|copyright/i.test(line) && /\b20\d\d\b/.test(line)) return true;
      return false;
    },
    fix: 'Compute it. A server component can call new Date().getFullYear() with no hydration mismatch - the value is rendered on the server and never re-evaluated in the browser.',
  },
  {
    id: 'raw-img-tag',
    severity: WARN,
    title: '<img> instead of the framework image component',
    files: /\.(tsx|jsx)$/,
    skip: /\b(email|mail|rss|feed)\b/i,
    test: (line) => /<img\s/.test(line) && !/data-wqg-ignore/.test(line),
    fix: 'Use next/image (or the framework equivalent) so dimensions are set, the format is negotiated, and the slot is reserved - a raw <img> with no width/height is a layout-shift source.',
  },
  {
    id: 'img-no-dimensions',
    severity: FAIL,
    title: '<img> with neither width/height nor an aspect ratio',
    files: /\.(tsx|jsx|html)$/,
    test: (line) =>
      /<img\s/.test(line) &&
      !/\b(width|height)=/.test(line) &&
      !/aspect-|\bfill\b/.test(line),
    fix: 'Give it width and height (or an aspect ratio). Without a reserved slot the image pops in and pushes the page down, which is a direct CLS hit.',
  },
  {
    id: 'set-state-in-effect',
    severity: WARN,
    title: 'useState written synchronously in a useEffect body',
    files: /\.(tsx|jsx)$/,
    /*
      Only the SYNCHRONOUS write is the anti-pattern.

      Setting state from inside a callback registered by the effect - a scroll
      handler, an IntersectionObserver, a subscription, a timer - is ordinary
      correct React and must not be flagged. An earlier version matched any
      `setX(` inside the effect and produced 15 findings on one project, every
      one of them a legitimate callback. The tell is nesting depth: a
      synchronous write sits at the effect's own top level, a callback write is
      one or more braces deeper.
    */
    test: (line, _f, ctx) =>
      ctx.inEffect && ctx.effectDepth <= 1 && !ctx.inCallback && /^\s*set[A-Z]\w*\(/.test(line),
    fix:
      'For state derived from an external source (localStorage, matchMedia, a subscription) use useSyncExternalStore. ' +
      'Setting state in an effect renders once with the wrong value, then again - a visible flash, and it trips react-hooks/set-state-in-effect.',
  },
  {
    id: 'vh-unit',
    severity: WARN,
    title: 'vh unit where dvh is meant',
    files: /\.(tsx|jsx|css|scss|html)$/,
    test: (line) => /\b\d+vh\b/.test(line) && !/dvh|svh|lvh/.test(line),
    fix:
      'On iOS Safari 100vh is the viewport WITHOUT the browser chrome, so a 100vh hero is taller than the screen and its bottom sits under the address bar. Use dvh (or svh for the smallest state).',
  },
  {
    id: 'text-justify-inter-character',
    severity: FAIL,
    title: 'text-justify: inter-character',
    files: /\.(css|scss|tsx|jsx)$/,
    test: (line) => /inter-character/.test(line),
    fix:
      'It is a CJK setting: it splits glyphs INSIDE a word. On a non-CJK script in a narrow column the browser puts one long word per line and stretches its letters across the measure. Measured case: a Tamil page became a column of single stretched words on a phone.',
  },
];

export default {
  name: 'patterns',
  description: 'source patterns measured to cause visual defects',

  async run(cfg) {
    const findings = [];
    const roots = cfg.sourceDirs ?? ['src', 'app', 'components', 'lib', 'messages', 'styles', 'public'];

    for (const rootName of roots) {
      const root = path.join(cfg.__root, rootName);
      for await (const file of walk(root, cfg.__root)) {
        let text;
        try {
          text = await readFile(file.full, 'utf8');
        } catch {
          continue;
        }
        const lines = text.split('\n');

        /*
          Minimal cross-line context. A block comment and a useEffect body both
          span lines, so neither can be recognised from one line alone.
        */
        const ctx = { inEffect: false, inComment: false };
        let effectDepth = 0;

        for (const [i, line] of lines.entries()) {
          // Block-comment tracking, evaluated BEFORE the rules see the line.
          // A line that opens and closes a comment is not "inside" one.
          const opens = /\/\*/.test(line);
          const closes = /\*\//.test(line);
          const wasInComment = ctx.inComment;
          if (opens && !closes) ctx.inComment = true;
          else if (closes) ctx.inComment = false;
          /*
            Treat the opening line itself as comment context too, so
            `/* text - here *\/` on one line is exempt like any other comment.
            `^\s*\*` covers JSDoc continuation lines; `^\s*\/\/` covers line
            comments. This is shared by JS, JSX and CSS: all three use the same
            block syntax, and CSS has no line-comment form to special-case.
          */
          const lineIsComment =
            wasInComment || opens || /^\s*\*/.test(line) || /^\s*\/\//.test(line);

          if (/useEffect\s*\(/.test(line)) { ctx.inEffect = true; effectDepth = 0; }
          if (ctx.inEffect) {
            /*
              Track brace depth INSIDE the effect so a rule can tell a
              synchronous write from one inside a callback. Depth 1 is the
              effect body itself; deeper means some function was opened -
              a handler, an observer, a timer - and a write there is normal.
            */
            const before = effectDepth;
            effectDepth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
            ctx.effectDepth = Math.min(before, effectDepth);
            // A line that opens a function literal starts callback context.
            ctx.inCallback = effectDepth > 1;
            if (effectDepth <= 0 && !/useEffect\s*\(/.test(line)) {
              ctx.inEffect = false;
              ctx.inCallback = false;
            }
          }

          for (const rule of RULES) {
            if (rule.files && !rule.files.test(file.rel)) continue;
            if (rule.skip && rule.skip.test(line)) continue;
            /*
              Comments are exempt from EVERY rule, not just the dash one.

              A comment cannot produce a visual defect, and the comments that
              mention a banned pattern are overwhelmingly the ones DOCUMENTING
              why it was removed - exactly the note a future reader needs. On a
              real project this was 3 of 5 aspect-square hits and the only
              inter-character hit: the gate was flagging its own remedy.

              A rule that genuinely needs to read comments (a TODO scanner)
              can opt back in with `readsComments: true`.
            */
            if (lineIsComment && !rule.readsComments) continue;
            if (!rule.test(line, file.rel, { ...ctx, inComment: lineIsComment })) continue;

            findings.push(
              finding({
                severity: rule.severity,
                probe: 'patterns',
                id: rule.id,
                title: rule.title,
                detail: `${file.rel}:${i + 1}  ${line.trim().slice(0, 100)}`,
                fix: rule.fix,
                selector: `${file.rel}:${i + 1}`,
              }),
            );
          }
        }
      }
    }
    return findings;
  },
};
