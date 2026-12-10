# Visual critique rubric

Run this critique against the **actual rendered screenshots and `visual-style` output**—never from memory of your CSS. Adopt the mindset of a demanding design director reviewing a first draft: do not congratulate yourself on "looking clean." Assume there are real flaws and hunt them down.

## Mandatory inspection passes
1. **Desktop above-the-fold (`1440x900`)** — Check focal hierarchy, proportion, and outer breathing room.
2. **Mobile (`390x844`)** — Check header wrapping, tap targets, horizontal overflow (`overflowX === 0`), and hero scale.
3. **Interactive states** — Trigger at least one key state change (tab switch, modal, filter, hover, or dark/light toggle if present) and confirm layout stability.

## Six-axis critique checklist

### 1. First-second focal hierarchy
- Does the eye land immediately on one unmistakable focal point above the fold?
- Is the primary CTA visually distinct from secondary actions without shouting?
- If you squint at the screenshot, do major sections separate cleanly by scale and space?

### 2. Typography & legibility
- Did the intended web font actually load, or did it silently fall back to system Arial/Times?
- Is there decisive contrast between display headings, section headings, body copy, and muted metadata?
- Are any headlines awkwardly wrapping onto a single orphan word, or overflowing their container?
- Are all numbers in KPIs, tables, and prices using `tabular-nums` and aligned cleanly?

### 3. Color, contrast & surface clarity
- Are body text and muted labels genuinely legible (`>= 4.5:1` for body, `>= 3:1` for large text/controls)?
- Is the palette restrained (one clear accent, harmonized neutrals), or are too many hues competing?
- Are surfaces layered with quiet precision, or are there heavy/muddy shadows and redundant nested borders ("cards inside cards")?

### 4. Composition, alignment & whitespace
- Are margins, gutters, and vertical section rhythms balanced—neither cramped nor full of accidental dead voids?
- Do icons, badges, inputs, and buttons share clean optical baselines and consistent heights?
- Are nested border radii concentric (`R_inner = max(0, R_outer - padding)`)?
- Do adjacent sections vary in composition instead of repeating identical card grids?

### 5. Media, assets & domain realism
- Are all images crisp, properly cropped (`object-cover` with sensible focal points), and free of distortion or broken-image placeholders?
- Is every piece of copy, metric, and label realistic and concise—zero `Lorem ipsum`, zero generic filler?

### 6. Responsive & edge-case polish
- Zero horizontal scrollbars (`overflowX === 0`) at both `1440px` and `390px`.
- Navigation, tables, and toolbars adapt gracefully on mobile without overlapping text or clipped buttons.

## Required refinement step
Before concluding, list **2–3 specific, high-impact visual flaws** observed in the rendered screenshots (naming the exact component/region and what looks off), apply the fixes in code, and capture a fresh verification screenshot to confirm the improvement.
