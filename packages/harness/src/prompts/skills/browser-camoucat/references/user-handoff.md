# Verification challenges and user handoff

## Automated challenges first

When the site presents an automated security challenge — a Cloudflare "Just a
moment..." interstitial, a Turnstile or hCaptcha checkbox, or a bot-detection
page — attempt to clear it automatically before asking the user.

Use the session's registered capabilities to clear the challenge:

- Coordinate clicks on challenge widgets via `browser_click_at`, guided by a
  current `browser_screenshot`.
- Cross-origin isolation headers (for example
  `cross-origin-opener-policy: same-origin`) can block clicks from reaching a
  challenge iframe; when the registered driver exposes a control such as
  Camoucat's `disable_coop`, prefer it for challenge pages.
- If the current workspace explicitly provides a verified challenge-clearance
  helper script, you may run it through `exec_command` when browser tools alone
  cannot clear the page.

Users with limited motor control — including many older adults and people with
physical disabilities — often cannot perform the precise clicks or puzzles a
challenge requires; a paused handoff can leave them stuck. Re-observe after
each attempt and keep trying within a reasonable budget (multiple rounds with
short waits). Do not report a challenge as a blocker on the first failure.

## Hand off only when automation cannot proceed

Hand off to the user only when:

- The step needs secrets the agent must not handle: passwords, recovery
  phrases, one-time SMS/email codes, or identity documents. Keep these in the
  user's browser; never ask them to paste secrets into the session.
- The challenge is an unsolvable human puzzle (image selection, audio
  challenge) after automated attempts have failed.
- Automated attempts have been exhausted and still fail.

Briefly tell the user which page and step need their input. Use a registered
handoff tool when the session reports that handoff is enabled. If the user
already controls the visible session, let them complete the step there. When
neither option is available, report the verification step as the blocker.

## After handoff

Wait for the user to return control. Confirm the intended tab and approved
origin with a fresh observation, then check the post-verification state before
continuing. Refresh any previous refs or screenshot mappings.