---
name: frontend-design
description: Design and build distinctive, high-craft web interfaces, landing pages, dashboards, and UI components with strong aesthetic discernment, intentional typography, cohesive color and surface systems, real visual assets, and browser-verified polish.
---

# Frontend design

Craft interfaces with restraint, visual hierarchy, and unmistakable intent. Great UI does not come from piling on effects; it comes from clear editorial decisions, optical precision, and inspecting the rendered result like a design director.

## 1. Read the context before choosing an aesthetic

Decide first whether this is an **existing product** or a **greenfield surface**.

- **Existing codebase (brownfield).** Inspect the existing CSS tokens, `tailwind.config.*`, theme files, font imports, and sibling components before writing a single line of CSS. Harmonizing with an established design language—and elevating it within its own grammar—is higher craft than injecting a foreign visual style.
- **Greenfield interface.** Before writing markup or styles, formulate a concise **Design Brief** (6 lines max, internal or brief upfront note):
  1. **Archetype & mood:** One deliberate aesthetic direction (never a mashup of conflicting trends).
  2. **Typography:** One expressive display/heading voice paired with one high-legibility body face (plus monospace for code/metrics).
  3. **Color & surface system:** Base canvas, elevated surface ramp, ink hierarchy, and **one** primary accent role (60-30-10 balance).
  4. **Hero focal point:** The single element the eye should land on first above the fold.
  5. **Layout rhythm:** How sections alternate in density, width, and asymmetry so no two adjacent bands feel repetitive.
  6. **Deliberate exclusions:** What you will explicitly leave out to protect clarity (e.g., no decorative gradients, no nested cards, no floating badges).

Load the relevant reference on demand via `skill_read` with `id: "builtin/frontend-design"` before finalizing your decisions:

| Need | Reference |
| --- | --- |
| Pick a cohesive aesthetic direction and avoid style clash | [Aesthetic archetypes](references/aesthetic-archetypes.md) |
| Choose font pairings, type scale, OKLCH palettes, and light/dark surfaces | [Typography and color](references/typography-and-color.md) |
| Structure grids, whitespace rhythm, optical alignment, and nested radii | [Layout and composition](references/layout-and-composition.md) |
| Craft hover/focus/empty/loading states and physical motion | [Interaction and motion](references/interaction-and-motion.md) |
| Run a structured visual critique against rendered screenshots | [Visual critique rubric](references/visual-critique-rubric.md) |

## 2. Non-negotiable craft guardrails

Prevent default "generic AI template" habits before they enter the DOM:

- **No default aesthetic cliches.** Never default to purple-blue gradients, neon glow borders, gratuitous glassmorphism, unmotivated floating pills, or stark `#000000` on `#ffffff` unless explicitly requested.
- **No card-inside-card nesting.** Establish hierarchy through whitespace, typographic scale/weight contrast, subtle surface shifts, and crisp `1px` hairline dividers—not boxes wrapped in boxes wrapped in shadows.
- **No emoji as UI icons.** Use clean monochrome SVGs or the project's icon set (e.g., Lucide, Phosphor, Radix Icons) with consistent stroke weight and optical alignment.
- **No placeholder copy or dead visual boxes.** Write realistic, concise, domain-accurate copy, labels, and data. Never ship `Lorem ipsum`, `Feature 1/2/3`, `John Doe`, or empty gray rectangles.
- **Real visual assets.** When a layout calls for hero art, editorial imagery, product photography, or empty-state illustrations—and `generate_image` is available—generate cohesive visuals directed to match your palette and mood rather than using broken external URLs or crude geometric placeholders. For charts and diagrams, build crisp semantic SVG or real charting components with clean axes and tabular numbers.
- **Complete interactive states.** Every interactive control must feel finished across `default`, `hover`, `active`, `focus-visible`, `disabled`, and data-driven `loading` / `empty` / `error` states.

## 3. Build with structural discipline

1. **Tokenize first.** Define CSS custom properties (or extend Tailwind theme tokens) for canvas, surfaces, borders, text ink levels, accent, radius scale, and type scale at the root before styling components.
2. **Compose above the fold with authority.** The initial viewport (`1440x900` desktop, `390x844` mobile) must read cleanly without clutter: clear visual anchor, decisive heading scale, legible primary action, and generous breathing room.
3. **Vary section cadence.** Alternate between full-bleed or wide focal bands, asymmetric two-column splits, tight data/spec strips, and open editorial margins. Never stack three identical centered card grids in a row.
4. **Enforce optical math.** Keep nested radii concentric (`R_inner = max(0, R_outer - padding)`), use `font-variant-numeric: tabular-nums` on every metric, price, timestamp, or table column, and keep line lengths between `45–75ch` for readable prose.

## 4. Mandatory render-and-critique loop

Treat the first render as a draft, never the finished piece. Whenever browser tools (`browser-camoucat`) are available:

1. **Preview the live render.** Open the local dev server or local HTML file (`file://` when `local_files` is supported) in the browser.
2. **Measure structure and styles.** Run `browser_run_preset` with `visual-style` (with `geometry: true` on key containers and root) to catch horizontal overflow, weak contrast, or cramped typography at both desktop (`1440x900`) and mobile (`390x844`).
3. **Inspect rendered screenshots.** Capture screenshots of the rendered page and load [Visual critique rubric](references/visual-critique-rubric.md) via `skill_read`.
4. **Critique without self-flattery.** Assume the first pass has visual flaws. Identify at least 2–3 concrete, pixel-level or compositional improvements (e.g., unbalanced whitespace, timid heading contrast, misaligned baseline, noisy borders, awkward mobile wrap), fix them, and re-inspect the updated render before finishing.

If browser tools are unavailable in the current session, verify markup/CSS/typecheck cleanly and note that live visual verification was not run.
