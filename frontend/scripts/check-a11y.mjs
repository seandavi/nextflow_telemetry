// Accessibility regression checks (#122): `npm run check`.
// Node ≥ 22.18 strips the TypeScript types from the .ts modules on import.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { T } from '../src/tokens.ts'
import { contrastRatio, levelAbove, LEVEL_LABEL } from '../src/lib/a11y.ts'

const SRC = new URL('../src/', import.meta.url).pathname

// --- contrast: WCAG AA for small text is 4.5:1 ---
assert.equal(contrastRatio('#000000', '#ffffff').toFixed(1), '21.0')
assert.equal(contrastRatio('#ffffff', '#ffffff'), 1)
assert.ok(contrastRatio('#6b7a96', T.surface) < 4.5, 'the pre-#122 muted colour failed AA on cards')
for (const [name, bg] of Object.entries({ bg: T.bg, sidebar: T.sidebar, surface: T.surface, elevated: T.elevated })) {
  for (const fg of ['muted', 'text']) {
    const r = contrastRatio(T[fg], bg)
    assert.ok(r >= 4.5, `T.${fg} on T.${name} is ${r.toFixed(2)}:1, below WCAG AA 4.5:1`)
  }
}

// --- non-colour status levels ---
assert.equal(levelAbove(2, 4, 6), 'ok')
assert.equal(levelAbove(4, 4, 6), 'ok')
assert.equal(levelAbove(5, 4, 6), 'warn')
assert.equal(levelAbove(6.1, 4, 6), 'bad')
assert.deepEqual(Object.keys(LEVEL_LABEL).sort(), ['bad', 'ok', 'warn'])

// --- source guards ---
const files = (dir) => readdirSync(join(SRC, dir)).filter(f => f.endsWith('.tsx')).map(f => join(SRC, dir, f))
const tsx = [join(SRC, 'App.tsx'), ...files('components'), ...files('pages')]
const read = (f) => readFileSync(f, 'utf8')

const css = read(join(SRC, 'index.css'))
assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid/, 'index.css needs a global :focus-visible ring')
assert.match(css, /\.sr-only\s*\{/, 'index.css needs the .sr-only utility')

for (const f of tsx) {
  const s = read(f)
  assert.doesNotMatch(s, /outline:\s*('none'|0\b)/, `${f}: inline outline:none hides the focus ring`)
  assert.doesNotMatch(s, /rgba\(107,\s*122,\s*150/, `${f}: dimmed muted colour fails contrast; use T.muted`)
  assert.doesNotMatch(s, />\s*↻\s*</, `${f}: icon-only refresh needs an accessible name; use RefreshButton`)
  for (const th of s.match(/<th\b[^>]*>/g) ?? []) {
    assert.match(th, /scope="(col|row)"/, `${f}: table header without scope: ${th}`)
  }
}

for (const f of files('pages')) {
  const s = read(f)
  const h1 = (s.match(/<h1\b/g) ?? []).length + (s.match(/level=\{1\}/g) ?? []).length
  assert.ok(h1 >= 1, `${f}: every page must render an <h1>`)
}

const app = read(join(SRC, 'App.tsx'))
assert.match(app, /<nav aria-label="Main"/)
assert.match(app, /<a key=\{item\.id\} href=\{pathFor\(item\.id\)\} aria-current=/, 'sidebar items must be real links')
assert.match(app, /<label htmlFor="auto-refresh"/, 'auto-refresh select needs a label')
assert.match(app, /aria-label="Sign out"/)

console.log('check-a11y: ok')
