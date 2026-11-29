/**
 * Regex inventory for the mail pipeline (engineering review round 2, §P0-1 fix 4): lists every regex
 * literal (and `new RegExp('literal')`) in src/lib/mail/*.ts, src/lib/voice/text.ts and
 * src/lib/agent/read-plan.ts, and flags the shapes that go super-linear on hostile mail:
 *
 *   nested      a repeated group whose iterations can split the same text: (x+)+, (\s*a\s*)*, (a*)*
 *   overlap     neighbouring open quantifiers that can trade characters: \s*\n?\s*, \s*(px)?\s*, \s*(.*?)
 *   backref     a backreference next to an open quantifier: url\(\s*(['"]?)(.*?)\1
 *   scan        unanchored pattern that starts with an open quantifier and can then fail:
 *               [a-z]{2,}[.!?], \s+\S*$, \b[\w.+-]+@ — O(n²) on a long run (every position re-scans it)
 *   reenter     unanchored literal prefix that the following open quantifier also matches: <[^>]*>, /v3/__(.+?)__;
 *   end         open quantifier right before $ in an unanchored pattern: \s+$, ["')]+$ (use trimEnd/endsWith)
 *   lookahead   a lookaround that scans to $ from every candidate: ;(?=(?:[^"]*"[^"]*")*[^"]*$)
 *   multiline   ^ under the m flag followed by a quantifier that crosses lines: ^\s*[-*]\s+ (gm)
 *
 * It is a heuristic lint (informational; always exits 0): a flag means "look at the input bound", not
 * "vulnerable". `nested`, `overlap` and `backref` are the cubic/exponential suspects.
 *
 *   node scripts/render/check-regex.mjs [--all] [--selftest] [--no-dynamic] [--recheck[=<node_modules dir>]] [--recheck-timeout=3000] [files…]
 *
 * `new RegExp(...)` built from module constants is captured by loading each file once (jiti) with
 * RegExp wrapped (--no-dynamic skips that); regexes built at call time are listed, unchecked.
 *
 * --recheck runs the `recheck` ReDoS checker on every regex when it can be found — it is not a repo
 * dependency: it is looked up in the repo, then the given dir, then $RECHECK_DIR, then the review's tools
 * install (/home/claude/research/eng2/tools/node_modules).
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const ts = require('typescript');

const args = process.argv.slice(2);
const SHOW_ALL = args.includes('--all');
const recheckArg = args.find((a) => a === '--recheck' || a.startsWith('--recheck='));
const RECHECK_TIMEOUT = Number((args.find((a) => a.startsWith('--recheck-timeout=')) || '=3000').split('=')[1]);
const explicit = args.filter((a) => !a.startsWith('--'));

const files = explicit.length
  ? explicit.map((f) => path.resolve(f))
  : [
      ...fs
        .readdirSync(path.join(root, 'src/lib/mail'))
        .filter((f) => f.endsWith('.ts'))
        .sort()
        .map((f) => path.join(root, 'src/lib/mail', f)),
      path.join(root, 'src/lib/voice/text.ts'),
      path.join(root, 'src/lib/agent/read-plan.ts'),
    ];

const SEVERE_SET = new Set(['nested', 'overlap', 'backref']);

// ── extraction ──────────────────────────────────────────────────────────────

function extract(file) {
  const src = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const rel = path.relative(root, file);
  const out = [];
  const visit = (n) => {
    if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const text = n.getText(sf);
      const last = text.lastIndexOf('/');
      out.push({ at: `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`, source: text.slice(1, last), flags: text.slice(last + 1) });
    } else if ((ts.isNewExpression(n) || ts.isCallExpression(n)) && n.expression.getText(sf) === 'RegExp' && n.arguments?.length) {
      const [a, f] = n.arguments;
      const lit = (x) => x && (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x));
      const at = `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
      if (lit(a) && (!f || lit(f))) out.push({ at, source: a.text, flags: f ? f.text : '' });
      else out.push({ at, dynamic: n.getText(sf).replace(/\s+/g, ' ').slice(0, 140) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * `new RegExp(template)` built from module constants (voice/text.ts): load each file once with jiti
 * while RegExp is wrapped, and keep what its top-level code constructs. Regexes built at call time are
 * still listed as dynamic.
 */
async function captureDynamic(list) {
  const want = list.filter((f) => /\.tsx?$/.test(f));
  if (!want.length) return [];
  const { createJiti } = await import('jiti');
  const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
  const captured = [];
  const Orig = globalThis.RegExp;
  const note = (r) => {
    const stack = new Error().stack || '';
    for (const f of want) {
      const m = new Orig(`${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+)`).exec(stack);
      if (m) return captured.push({ file: f, line: +m[1], source: r.source, flags: r.flags });
    }
  };
  globalThis.RegExp = new Proxy(Orig, {
    construct(t, a, nt) {
      const r = Reflect.construct(t, a, nt);
      note(r);
      return r;
    },
    apply(t, self, a) {
      const r = Reflect.apply(t, self, a);
      note(r);
      return r;
    },
  });
  try {
    for (const f of want) {
      try {
        await jiti.import(f);
      } catch {
        /* a module that cannot load here: its dynamic regexes stay unchecked */
      }
    }
  } finally {
    globalThis.RegExp = Orig;
  }
  return captured;
}

// ── a small regex parser (enough for shape checks) ──────────────────────────

function parse(src, flags) {
  const uni = /[uv]/.test(flags);
  let i = 0;
  const alt = () => {
    const alts = [seq()];
    while (src[i] === '|') {
      i++;
      alts.push(seq());
    }
    return alts;
  };
  const seq = () => {
    const terms = [];
    while (i < src.length && src[i] !== '|' && src[i] !== ')') {
      const start = i;
      const a = atom();
      let min = 1;
      let max = 1;
      let lazy = false;
      const q = quant();
      if (q) {
        ({ min, max } = q);
        if (src[i] === '?') {
          lazy = true;
          i++;
        }
      }
      terms.push({ atom: a, min, max, lazy, src: src.slice(start, i) });
    }
    return terms;
  };
  const quant = () => {
    const c = src[i];
    if (c === '*') return i++, { min: 0, max: Infinity };
    if (c === '+') return i++, { min: 1, max: Infinity };
    if (c === '?') return i++, { min: 0, max: 1 };
    if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
      if (m) {
        i += m[0].length;
        return { min: +m[1], max: m[2] ? (m[3] === '' ? Infinity : +m[3]) : +m[1] };
      }
    }
    return null;
  };
  const atom = () => {
    const c = src[i];
    if (c === '(') {
      i++;
      let kind = 'capture';
      if (src.startsWith('?:', i)) (kind = 'group'), (i += 2);
      else if (src.startsWith('?=', i) || src.startsWith('?!', i)) (kind = 'lookahead'), (i += 2);
      else if (src.startsWith('?<=', i) || src.startsWith('?<!', i)) (kind = 'lookbehind'), (i += 3);
      else if (src.startsWith('?<', i)) i = src.indexOf('>', i) + 1;
      else if (src[i] === '?') {
        const m = /^\?[a-z-]*:/.exec(src.slice(i));
        if (m) (kind = 'group'), (i += m[0].length);
      }
      const alts = alt();
      if (src[i] === ')') i++;
      return { type: 'group', kind, alts };
    }
    if (c === '[') {
      const start = i++;
      if (src[i] === '^') i++;
      let depth = 0;
      while (i < src.length && (src[i] !== ']' || depth > 0)) {
        if (src[i] === '\\') i++;
        else if (flags.includes('v') && src[i] === '[') depth++;
        else if (flags.includes('v') && src[i] === ']') depth--;
        i++;
      }
      i++;
      return { type: 'set', src: src.slice(start, i) };
    }
    if (c === '\\') {
      const n = src[i + 1];
      let m;
      if ((m = /^\\([1-9]\d*)/.exec(src.slice(i)))) return (i += m[0].length), { type: 'backref' };
      if (n === 'k' && src[i + 2] === '<') return (i = src.indexOf('>', i) + 1), { type: 'backref' };
      if (n === 'b' || n === 'B') return (i += 2), { type: 'assert', src: `\\${n}` };
      if ((n === 'p' || n === 'P' || (n === 'u' && uni)) && src[i + 2] === '{') {
        const s = src.slice(i, src.indexOf('}', i) + 1);
        return (i += s.length), { type: 'set', src: s };
      }
      const len = n === 'u' ? 6 : n === 'x' ? 4 : n === 'c' ? 3 : 2;
      const s = src.slice(i, i + len);
      return (i += len), { type: 'set', src: s };
    }
    if (c === '^' || c === '$') return i++, { type: 'assert', src: c };
    const cp = src.codePointAt(i);
    const s = uni && cp > 0xffff ? src.slice(i, i + 2) : src[i];
    i += s.length;
    return { type: 'set', src: s };
  };
  const alts = alt();
  return alts;
}

// ── character sets by sampling ──────────────────────────────────────────────

const BASE_SAMPLE = [...' \t\n\r  ​\u0000abehimnoprstuxzABEXZ0159.,;:!?-_+*/\\|()[]{}<>"\'`=&#@%$^~…’”·•éßЖ中'];

function makeSets(source, flags) {
  // sample: a fixed alphabet plus every character the pattern itself mentions
  const sample = [...new Set([...BASE_SAMPLE, ...source.replace(/\\[a-zA-Z]/g, '')])];
  const f = flags.replace(/[gymd]/g, '');
  const cache = new Map();
  const ofSet = (atomSrc) => {
    if (cache.has(atomSrc)) return cache.get(atomSrc);
    let re;
    try {
      re = new RegExp(`^(?:${atomSrc})$`, f);
    } catch {
      re = null;
    }
    const s = new Set();
    if (re) sample.forEach((ch, k) => re.test(ch) && s.add(k));
    cache.set(atomSrc, s);
    return s;
  };
  return { ofSet, sample };
}

const union = (...ss) => {
  const u = new Set();
  for (const s of ss) for (const x of s) u.add(x);
  return u;
};
const overlaps = (a, b) => {
  for (const x of a) if (b.has(x)) return true;
  return false;
};
const subset = (a, b) => a.size > 0 && [...a].every((x) => b.has(x));

function analyze(source, flags) {
  const alts = parse(source, flags);
  const { ofSet, sample } = makeSets(source, flags);
  const NL = sample.indexOf('\n');
  const labels = new Map(); // label → detail
  const add = (label, detail) => {
    if (!labels.has(label)) labels.set(label, detail);
  };

  const isLook = (t) => t.atom.type === 'group' && (t.atom.kind === 'lookahead' || t.atom.kind === 'lookbehind');
  const zeroWidth = (t) => t.atom.type === 'assert' || isLook(t);
  const open = (t) => t.max === Infinity;
  const allChars = (a) => {
    if (a.type === 'set') return ofSet(a.src);
    if (a.type === 'group' && !(a.kind === 'lookahead' || a.kind === 'lookbehind')) return union(...a.alts.flat().map((t) => allChars(t.atom)));
    return new Set();
  };
  const nullable = (t) => t.min === 0 || zeroWidth(t) || t.atom.type === 'backref' || (t.atom.type === 'group' && t.atom.alts.some((s) => s.every(nullable)));
  // chars an open quantifier at the start / end of a term can absorb. A repeated group of single
  // characters ((?:ab)+) acts like a class; otherwise only its body's own open edges count.
  const classLike = (a) => a.type === 'set' || (a.type === 'group' && a.alts.every((s) => s.every((t) => zeroWidth(t) || (t.max === 1 && t.min === 1 && t.atom.type === 'set'))));
  const edge = (t, pick) => {
    if (zeroWidth(t)) return new Set();
    if (open(t) && classLike(t.atom)) return allChars(t.atom);
    if (t.atom.type === 'group') return union(...t.atom.alts.map(pick));
    return new Set();
  };
  const head = (t) => edge(t, headSeq);
  const tail = (t) => edge(t, tailSeq);
  function headSeq(terms) {
    let acc = new Set();
    for (const t of terms) {
      if (zeroWidth(t)) continue;
      acc = union(acc, head(t));
      if (!nullable(t)) break;
    }
    return acc;
  }
  function tailSeq(terms) {
    let acc = new Set();
    for (let k = terms.length - 1; k >= 0; k--) {
      const t = terms[k];
      if (zeroWidth(t)) continue;
      acc = union(acc, tail(t));
      if (!nullable(t)) break;
    }
    return acc;
  }
  const failable = (terms) => terms.some((t) => !nullable(t) || zeroWidth(t));
  const hasOpen = (terms) => terms.some((t) => open(t) || (t.atom.type === 'group' && t.atom.alts.some(hasOpen)));
  const hasEnd = (terms) => terms.some((t) => (t.atom.type === 'assert' && t.atom.src === '$') || (t.atom.type === 'group' && t.atom.alts.some(hasEnd)));
  let backrefs = false;

  const walkSeq = (terms) => {
    for (let k = 0; k < terms.length; k++) {
      const t = terms[k];
      if (t.atom.type === 'backref') backrefs = true;
      if (t.atom.type === 'group') {
        t.atom.alts.forEach(walkSeq);
        if (isLook(t) && t.atom.alts.some((s) => hasOpen(s) && hasEnd(s))) add('lookahead', t.src);
        // nested: iteration k's tail can trade characters with iteration k+1's head (or the body is empty-able)
        if (t.max > 1 && !isLook(t)) {
          const heads = union(...t.atom.alts.map(headSeq));
          const bodyOpen = t.atom.alts.some(hasOpen);
          if (bodyOpen && t.atom.alts.some((s) => overlaps(tailSeq(s), heads))) add('nested', t.src);
          else if (open(t) && t.atom.alts.some((s) => s.every(nullable))) add('nested', `${t.src} (body can be empty)`);
        }
      }
      // overlap: an open tail followed (through optional terms, or single atoms it also matches) by an open head
      const T = tail(t);
      if (!T.size) continue;
      for (let j = k + 1; j < terms.length; j++) {
        const u = terms[j];
        if (zeroWidth(u)) continue;
        if (overlaps(T, head(u))) {
          add('overlap', `${t.src} … ${u.src}`);
          break;
        }
        const single = u.atom.type === 'set' && u.max <= 1;
        if (nullable(u) || (single && subset(ofSet(u.atom.src), T))) continue;
        break;
      }
    }
  };
  alts.forEach(walkSeq);
  if (backrefs && alts.some(hasOpen)) add('backref', 'backreference with an open quantifier');

  for (const terms of alts) {
    const first = terms.findIndex((t) => !(t.atom.type === 'assert' && /^\\[bB]$/.test(t.atom.src)) && !(t.atom.type === 'group' && t.atom.kind === 'lookbehind'));
    if (first < 0) continue;
    const lead = terms[first];
    const anchored = (lead.atom.type === 'assert' && lead.atom.src === '^') || flags.includes('y');
    if (anchored) {
      const next = terms[first + 1];
      if (flags.includes('m') && lead.atom.src === '^' && next && open(next) && allChars(next.atom).has(NL) && failable(terms.slice(first + 2)))
        add('multiline', `^${next.src}`);
      continue;
    }
    // scan: starts with an open quantifier, and the rest can fail
    if (head(lead).size && failable(terms.slice(first + 1))) add('scan', lead.src);
    else {
      // reenter: mandatory single atoms, then an open quantifier that also matches the first of them
      let m = first;
      while (m < terms.length && (zeroWidth(terms[m]) || (terms[m].atom.type === 'set' && terms[m].max === 1))) m++;
      // (every prefix atom can occur inside the run, so the run holds many starts that each re-scan it)
      const run = m < terms.length ? head(terms[m]) : new Set();
      const prefix = terms.slice(first, m).filter((x) => !zeroWidth(x) && x.min >= 1);
      if (prefix.length && run.size && prefix.every((x) => overlaps(ofSet(x.atom.src), run)) && failable(terms.slice(m + 1)))
        add('reenter', `${terms.slice(first, m).map((x) => x.src).join('')} ${terms[m].src}`);
    }
    // end: an open quantifier that reaches $ through optional terms only
    for (let k = first; k < terms.length; k++) {
      if (!open(terms[k])) continue;
      let j = k + 1;
      while (j < terms.length && nullable(terms[j]) && !zeroWidth(terms[j])) j++;
      if (terms[j]?.atom.type === 'assert' && terms[j].atom.src === '$') {
        add('end', `${terms[k].src}$`);
        break;
      }
    }
  }
  return labels;
}

if (args.includes('--selftest')) {
  const cases = [
    ['(x+)+$', '', 'nested'], ['(\\s*a\\s*)*$', '', 'nested'], ['(?:\\.[\\w-]+)+', '', null], ['\\s*\\n?\\s*x', '', 'overlap'],
    ['^\\s*(-?[\\d.]+)\\s*(px|pt|em|rem|%)?\\s*(!important)?\\s*$', 'i', 'overlap'], ['url\\(\\s*([\'"]?)(.*?)\\1\\s*\\)', 'gi', 'backref'],
    ['[a-z]{2,}[.!?]', 'i', 'scan'], ['\\s+$', '', 'scan'], ['<[^>]*>', 'g', 'reenter'], ['\\/v3\\/__(.+?)__;', '', 'reenter'], ['\\s+$', '', 'end'],
    [';(?=(?:[^"]*"[^"]*")*[^"]*$)', '', 'lookahead'], ['(?:[^"]*"[^"]*")*[^"]*$', '', null], ['(?:ab)+[ab]*c', '', 'overlap'], ['\\s*(?:\\s)+x', '', 'overlap'], ['^\\s*[-*+•]\\s+', 'gm', 'multiline'], ['^\\d+$', '', null], ['\\s+', 'g', null], ['[{;]\\s*[a-z-]+\\s*:\\s*[^;{}\\s][^;{}]*;', 'i', null],
  ];
  let bad = 0;
  for (const [src, fl, want] of cases) {
    const got = analyze(src, fl);
    const ok = want ? got.has(want) : ![...got.keys()].some((l) => SEVERE_SET.has(l));
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'BAD '} /${src}/${fl} → ${[...got.keys()].join(',') || '—'} (want ${want || 'no cubic flag'})`);
  }
  process.exit(bad ? 1 : 0);
}

// ── recheck (optional) ──────────────────────────────────────────────────────

function findRecheck() {
  const dirs = [path.join(root, 'node_modules'), recheckArg?.includes('=') ? recheckArg.split('=')[1] : '', process.env.RECHECK_DIR || '', '/home/claude/research/eng2/tools/node_modules'].filter(Boolean);
  for (const d of dirs) {
    try {
      return { check: createRequire(path.join(path.resolve(d), 'noop.js'))('recheck').check, from: d };
    } catch {
      /* next */
    }
  }
  return null;
}

// ── report ──────────────────────────────────────────────────────────────────

const ORDER = ['nested', 'overlap', 'backref', 'lookahead', 'multiline', 'scan', 'reenter', 'end'];
const SEVERE = new Set(['nested', 'overlap', 'backref']);
const regexes = files.flatMap(extract);
// resolve `new RegExp(...)` sites from what the module built at load time (nearest captured line)
if (!args.includes('--no-dynamic')) {
  const seen = new Set(regexes.filter((r) => !r.dynamic).map((r) => `${r.at.split(':')[0]}|${r.source}|${r.flags}`));
  const caps = (await captureDynamic(files)).filter((c) => {
    const k = `${path.relative(root, c.file)}|${c.source}|${c.flags}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  for (const c of caps) {
    const rel = path.relative(root, c.file);
    const sites = regexes.filter((r) => r.dynamic && !r.resolved && r.at.startsWith(`${rel}:`));
    let best = null;
    for (const r of sites) {
      const d = Math.abs(+r.at.split(':')[1] - c.line);
      if (d <= 8 && (!best || d < best.d)) best = { r, d };
    }
    if (best) {
      best.r.resolved = true;
      regexes.push({ at: best.r.at, source: c.source, flags: c.flags, built: true });
    } else regexes.push({ at: `${rel}:~${c.line}`, source: c.source, flags: c.flags, built: true });
  }
}
const literal = regexes.filter((r) => !r.dynamic);
const dynamic = regexes.filter((r) => r.dynamic && !r.resolved);

let recheck = null;
if (recheckArg) {
  recheck = findRecheck();
  if (!recheck) console.log('# --recheck: `recheck` not found (repo, --recheck=<node_modules dir>, $RECHECK_DIR, eng2/tools); heuristics only');
  else console.log(`# recheck from ${recheck.from} (timeout ${RECHECK_TIMEOUT} ms per regex)`);
}

const rows = [];
for (const r of literal) {
  let labels;
  try {
    labels = analyze(r.source, r.flags);
  } catch (e) {
    labels = new Map([['parse-error', String(e?.message || e)]]);
  }
  let rc;
  if (recheck) {
    try {
      const res = await recheck.check(r.source, r.flags.replace(/[dv]/g, ''), { timeout: RECHECK_TIMEOUT, checker: 'auto' });
      rc = res.status === 'vulnerable' ? `${res.complexity?.summary || 'vulnerable'}${res.attack?.pattern ? ` — attack ${res.attack.pattern.slice(0, 60)}` : ''}` : res.status;
    } catch (e) {
      rc = `error ${String(e?.message || e).slice(0, 60)}`;
    }
  }
  rows.push({ ...r, labels, rc });
}

const show = (s) => (s.length > 130 ? `${s.slice(0, 127)}…` : s);
const fmt = (r) => {
  const tags = ORDER.filter((l) => r.labels.has(l)).map((l) => `${l}: ${r.labels.get(l)}`);
  if (r.labels.has('parse-error')) tags.push(`parse-error: ${r.labels.get('parse-error')}`);
  const rc = r.rc && r.rc !== 'safe' ? `  ⟨recheck ${r.rc}⟩` : '';
  return `${r.at.padEnd(34)} /${show(r.source)}/${r.flags}${r.built ? '  (built at load)' : ''}\n${''.padEnd(36)}${tags.join(' | ') || '—'}${rc}`;
};

const severe = rows.filter((r) => [...r.labels.keys()].some((l) => SEVERE.has(l)));
const quad = rows.filter((r) => !severe.includes(r) && r.labels.size);
const missed = recheck ? rows.filter((r) => !r.labels.size && r.rc && !['safe', 'unknown'].includes(r.rc) && !r.rc.startsWith('error')) : [];

console.log(`# ${literal.length} regexes in ${files.length} files (${literal.filter((r) => r.built).length} of them built with new RegExp at load time; ${dynamic.length} built at call time, unchecked)`);
console.log(`\n## cubic / exponential suspects (nested, overlap, backref): ${severe.length}`);
severe.forEach((r) => console.log(fmt(r)));
console.log(`\n## quadratic suspects on unbounded input (scan, reenter, end, lookahead, multiline): ${quad.length}`);
quad.forEach((r) => console.log(fmt(r)));
if (recheck) {
  console.log(`\n## recheck-only findings (no heuristic flag): ${missed.length}`);
  missed.forEach((r) => console.log(fmt(r)));
}
if (dynamic.length) {
  console.log(`\n## new RegExp at call time (not checked): ${dynamic.length}`);
  dynamic.forEach((r) => console.log(`${r.at.padEnd(34)} ${r.dynamic}`));
}
if (SHOW_ALL) {
  console.log(`\n## unflagged: ${rows.filter((r) => !r.labels.size).length}`);
  rows.filter((r) => !r.labels.size).forEach((r) => console.log(`${r.at.padEnd(34)} /${show(r.source)}/${r.flags}${r.rc ? `  ⟨recheck ${r.rc}⟩` : ''}`));
}
const counts = ORDER.map((l) => `${l} ${rows.filter((r) => r.labels.has(l)).length}`).join(', ');
console.log(`\n# flagged ${severe.length + quad.length} of ${literal.length} (${counts})${recheck ? `; recheck vulnerable ${rows.filter((r) => r.rc && /polynomial|exponential|vulnerable/.test(r.rc)).length}` : ''} — informational, exit 0`);
