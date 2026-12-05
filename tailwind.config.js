const token = (name) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ['./web/index.html', './web/src/**/*.ts'],
  theme: {
    extend: {
      colors: {
        canvas: token('canvas'),
        surface: token('surface'),
        sunken: token('sunken'),
        line: token('line'),
        'line-strong': token('line-strong'),
        ink: token('ink'),
        muted: token('muted'),
        faint: token('faint'),
        signal: token('signal'),
        'signal-soft': token('signal-soft'),
        'signal-ink': token('signal-ink'),
        ok: token('ok'),
        'ok-soft': token('ok-soft'),
        warn: token('warn'),
        'warn-soft': token('warn-soft'),
        danger: token('danger'),
        'danger-soft': token('danger-soft'),
        'on-ink': token('on-ink')
      },
      fontFamily: {
        sans: ['"Geist"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['"Geist Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace']
      },
      borderRadius: {
        card: '14px'
      },
      boxShadow: {
        lift: '0 1px 0 rgb(var(--shadow) / 0.04), 0 8px 24px -12px rgb(var(--shadow) / 0.18)',
        pop: '0 24px 64px -24px rgb(var(--shadow) / 0.45)'
      }
    }
  },
  plugins: []
};
