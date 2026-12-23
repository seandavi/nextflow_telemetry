// Pure accessibility helpers: WCAG contrast and non-color status levels.
// No React imports, so scripts/check-a11y.mjs can load this under plain Node.

/** Relative luminance of a #rrggbb colour (WCAG 2.x). */
export function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) throw new Error(`luminance: expected #rrggbb, got ${hex}`)
  const n = parseInt(m[1]!, 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!
}

/** WCAG contrast ratio between two #rrggbb colours, from 1 to 21. */
export function contrastRatio(fg: string, bg: string): number {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x)
  return (a! + 0.05) / (b! + 0.05)
}

/** Severity of a value, so status is carried by an icon and text, not colour alone. */
export type Level = 'ok' | 'warn' | 'bad'

export const LEVEL_LABEL: Record<Level, string> = { ok: 'Normal', warn: 'Elevated', bad: 'High' }

/** Higher is worse: `bad` above `bad`, `warn` above `warn`. */
export function levelAbove(value: number, warn: number, bad: number): Level {
  return value > bad ? 'bad' : value > warn ? 'warn' : 'ok'
}
