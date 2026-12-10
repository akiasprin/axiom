# Layout and composition

Layout is the art of controlling where the eye rests, where it moves next, and how much breathing room surrounds each decision.

## Breaking the "three centered cards" habit
Defaulting every section to a centered title above three equal bordered cards is the single clearest tell of a generic template. Instead:

- **Use asymmetric splits** (e.g., `5fr / 7fr` or `4fr / 8fr`) with a sticky narrative column on one side and visual evidence, interactive preview, or structured spec list on the other.
- **Vary section cadence.** Alternate between:
  1. High-impact hero (left-aligned editorial or full-bleed framed showcase)
  2. Tight horizontal metric / credibility strip separated by `1px` hairlines
  3. Asymmetric feature showcase with real UI preview or generated visual
  4. Bento / uneven grid where one primary tile spans `2x` the visual weight of secondary tiles
  5. Open, generous closing band with a single crisp action
- **Separate with space and hairlines, not boxes.** Before putting a card border around a group of items, ask whether generous vertical spacing (`32–48px`) and a subtle `1px` divider between rows looks cleaner and more confident.

## Spatial scale & rhythm
Stick to a strict `4px` / `8px` spatial ladder (`4, 8, 12, 16, 24, 32, 48, 64, 96, 128px`):
- **Proximity law:** The gap *inside* a component (e.g., label to input `6–8px`, heading to paragraph `8–12px`) must be visibly smaller than the gap *between* sibling items (`20–32px`), which must be visibly smaller than the gap *between* major sections (`72–128px`).
- **Outer container width:**
  - Reading / editorial pages: `680–840px` for prose, up to `1200px` for media breakouts.
  - Marketing / SaaS showcases: `1120–1280px` max-width with `clamp(20px, 4vw, 48px)` horizontal page padding.
  - Dashboards / workbenches: fluid full-viewport (`100dvh`) split panes with disciplined `16–24px` gutters.

## Optical precision & nested geometry
Small geometric errors register subconsciously as "amateur":
- **Concentric border radii:** When a rounded element sits inside a padded rounded container, enforce:
  `R_inner = max(0, R_outer - padding)`
  For example, a `16px` outer card with `8px` inner padding gets an `8px` inner image/button radius—never `16px` inside `16px`.
- **Optical alignment:** Icons next to text should align to the cap-height/x-height center (`align-items: center` with matched `line-height`), and play triangles or arrow icons inside circular buttons often need a `1–2px` optical nudge along their pointing axis.
- **Consistent control heights:** Align buttons, inputs, selects, and segmented controls on a single height rhythm (e.g., `32px` compact, `40px` standard, `48px` hero CTA) so horizontal toolbars never look jagged.
- **Prevent text collision & overflow:** Guard dynamic labels with `min-width: 0` on flex/grid children, explicit truncation (`text-overflow: ellipsis`) where single-line is required, and zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`).

## Responsive discipline
Design desktop (`1440x900`) and mobile (`390x844`) as first-class compositions, not an afterthought:
- Collapse multi-column nav bars cleanly into a single crisp action or accessible drawer—never let nav links wrap awkwardly into two uneven lines.
- Keep mobile tap targets at least `44x44px` with comfortable thumb spacing.
- Scale hero padding and display typography smoothly via `clamp(...)` so mobile never wastes the entire first viewport on empty margins or clipped 72px headlines.
