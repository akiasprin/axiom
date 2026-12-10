# Typography and color

Typography and color carry roughly 80% of perceived visual quality before a user reads a single sentence. Engineer them as a system, not ad-hoc hex codes and font sizes.

## Typography system

### Pairing & font selection
- **Break the default.** Avoid defaulting to plain `Inter` / `Arial` / system sans for greenfield showcases when web fonts are permitted. Pair **one** voice with character (display/headings) with **one** workhorse body face, plus a monospace face for code, shortcuts, and tabular metrics.
- **Respect offline / restricted environments.** If the environment blocks external font CDNs (such as Google Fonts), use well-crafted local font stacks (`ui-serif, Georgia, Cambria, serif` for editorial; `ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` for utility; `ui-monospace, "SF Mono", Menlo, monospace` for data) and lean harder on scale contrast, weight contrast, and tracking.

### Type scale & optical tuning
Establish a clear ratio so hierarchy reads at a glance from arm's length:

| Role | Typical size | Weight | Line height | Tracking |
| --- | --- | --- | --- | --- |
| Display / Hero | `clamp(2.5rem, 5vw, 4.75rem)` | `500–700` | `1.02–1.10` | `-0.03em` to `-0.045em` |
| Section H2 | `clamp(1.75rem, 3vw, 2.5rem)` | `500–600` | `1.12–1.20` | `-0.02em` to `-0.03em` |
| Card / Subhead H3 | `1.125rem–1.375rem` | `500–600` | `1.25–1.35` | `-0.01em` |
| Body | `0.9375rem–1.0625rem` (`15–17px`) | `400` | `1.55–1.65` | `0` |
| Caption / Meta | `0.75rem–0.8125rem` (`12–13px`) | `400–500` | `1.40–1.50` | `0` to `+0.01em` |
| Eyebrow / Overline | `0.6875rem–0.75rem` (`11–12px`) | `500–600` | `1.20` | `+0.08em` to `+0.12em` (uppercase) |

- **Optical details that signal craft:**
  - Apply `text-wrap: balance` to headings and `text-wrap: pretty` to paragraphs so headlines never strand a single orphan word.
  - Apply `font-variant-numeric: tabular-nums` to all KPIs, prices, percentages, tables, timers, and counters.
  - Constrain readable prose width to `50–70ch`. Never let a paragraph stretch 1200px across a desktop screen.
  - Use `-webkit-font-smoothing: antialiased` on dark-mode surfaces where light text otherwise blooms too thick.

## Color & surface engineering

### Semantic token ladder (60-30-10 discipline)
Define tokens by **role**, never by raw hue names:
- **60% Canvas (`--bg-canvas`):** The quiet backdrop. Prefer slightly warm or slightly cool off-whites (`#faf9f6`, `#f8fafc`) or rich deep charcoals (`#0b0d10`, `#111113`) over harsh `#ffffff` or `#000000`.
- **30% Surfaces & ink (`--bg-surface`, `--bg-elevated`, `--text-primary`, `--text-secondary`, `--text-muted`, `--border-subtle`):** Use subtle lightness steps (in OKLCH, `ΔL ≈ 0.03–0.05` between adjacent surface tiers) and three distinct ink opacities/lightnesses so primary copy, metadata, and disabled labels separate effortlessly.
- **10% Accent (`--accent`, `--accent-hover`, `--accent-soft`, `--accent-ink`):** Pick **one** purposeful accent hue. Use it for the primary CTA, active indicator, and focus ring—not every heading, icon, and badge.
- **Tinted neutrals:** Give grays a whisper of chroma (`oklch(... 0.008–0.015 H)`) harmonized with your accent or canvas temperature. Pure mathematically flat grays often feel lifeless next to warm or cool accents.

### Light mode vs. dark mode physics
Never build dark mode by mechanically inverting light mode colors:
- **Light mode** communicates depth through subtle ambient shadows (`0 1px 2px rgba(0,0,0,0.04), 0 8px 24px rgba(0,0,0,0.05)`) combined with crisp hairline borders.
- **Dark mode** communicates depth through **surface lightness** (higher elevation = slightly lighter surface, not darker) paired with low-alpha light borders (`rgba(255,255,255,0.07–0.12)`) and an optional faint top inner highlight (`inset 0 1px 0 rgba(255,255,255,0.06)`). Desaturate bright accents slightly in dark mode so they do not vibrate against dark backgrounds.

### Contrast & accessibility floor
- Normal body text and interactive labels: **>= 4.5:1** contrast ratio against their actual composited background.
- Large headings (`>= 24px` or `18.66px` bold) and essential UI borders/icons: **>= 3:1**.
- Never place light text directly over an un-scrimmed photograph; use a subtle directional gradient scrim (`rgba(0,0,0,0.0)` to `rgba(0,0,0,0.68)`) behind the text region.
