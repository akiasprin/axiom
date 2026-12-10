# Interaction and motion

Motion and state feedback should make an interface feel physically grounded and responsive—never theatrical or sluggish.

## Physics-based timing & easing
Never use `linear` for UI transitions (except continuous progress spinners) and avoid default sluggish `ease` curves on crisp controls:
- **Micro-interactions (hover, press, toggle, border/color shift):** `120–180ms` with `cubic-bezier(0.2, 0, 0, 1)`.
- **Panels, drawers, modals, dropdowns:** `220–320ms` with an assertive ease-out `cubic-bezier(0.16, 1, 0.3, 1)` on enter, and a slightly faster `160–200ms` ease-in on exit.
- **Choreographed entrance:** If using initial page reveal, limit it to a subtle `8–16px` `translateY` + opacity fade across 2–4 above-the-fold groups (`50–70ms` stagger). Never make the user wait more than `400ms` to read or click primary content.
- **GPU-friendly properties only:** Animate `transform` and `opacity` (plus lightweight `color`/`background-color`/`border-color`). Never animate `width`, `height`, `top`, `left`, or `box-shadow` spread on large surfaces.

## Complete 6-state coverage
Every interactive surface should feel intentional in every state:
1. **Default:** Clear visual affordance—buttons look clickable, inputs look editable, links are distinguishable from prose.
2. **Hover:** Tactile, subtle feedback (surface shift, border brightening, `1–2px` icon nudge, or gentle shadow lift)—never jarring scale jumps that shake neighboring text.
3. **Active / Pressed:** Crisp tactile compression (`transform: scale(0.98)` or slightly deeper surface tone) so clicks register physically.
4. **Focus-visible:** Dedicated keyboard focus ring (`outline: 2px solid var(--accent); outline-offset: 2px`) using `:focus-visible` so keyboard navigation is effortless without ugly mouse-click outlines.
5. **Disabled:** Clearly attenuated opacity (`0.45–0.55`), `cursor: not-allowed`, and no hover affordance.
6. **Loading, empty, and error states:**
   - Replace blank flashes with quiet, proportioned skeletons or inline button spinners that preserve button width.
   - Design empty states with one clear sentence explaining what belongs here and one direct action to create the first item.
   - Surface inline validation and error banners in semantic red with calm, actionable wording.

## Accessibility & restraint
- Always honor `@media (prefers-reduced-motion: reduce)` by disabling transforms/staggers and falling back to instant or short opacity crossfades.
- Never hijack native browser scrolling (no laggy JS scroll-jacking).
- Keep tooltips, popovers, and dialogs keyboard-dismissible (`Escape`) with clear backdrop contrast.
