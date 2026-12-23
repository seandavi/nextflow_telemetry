export const T = {
  bg:        '#080c14',
  sidebar:   '#0a0f1c',
  surface:   '#0f1623',
  elevated:  '#161f2e',
  border:    'rgba(255,255,255,0.07)',
  borderHi:  'rgba(255,255,255,0.13)',
  text:      '#e2e8f0',
  // ≥ 4.5:1 (WCAG AA, small text) on bg, sidebar, surface and elevated; scripts/check-a11y.mjs enforces it.
  muted:     '#8a99b5',
  accent:    'oklch(0.65 0.16 160)',
  accentDim: 'oklch(0.65 0.16 160 / 0.15)',
  green:     'oklch(0.68 0.15 145)',
  amber:     'oklch(0.78 0.14 75)',
  red:       'oklch(0.62 0.18 22)',
  blue:      'oklch(0.68 0.14 230)',
} as const
