---
name: screenshots-spec-is-not-a-visual-assertion
description:
  No e2e spec compares pixels; screenshots.spec.ts only writes docs/screenshots
  PNGs, clipped to the device frame, and covers home/contacts
  list/messages/media/bank/settings/tablet only
metadata:
  type: project
---

# The screenshots spec is not a visual assertion

As of 2026-12-20, nothing under `web/e2e/` calls `toHaveScreenshot`. The only
spec that captures images is `screenshots.spec.ts`. It writes PNGs into the
tracked `docs/screenshots/` directory, clipped to the phone or tablet frame,
with `animations: 'disabled'`. It covers the home screen, the contacts list, a
messages thread, media, bank, settings, the tablet home, tablet settings, and
the blabber add-on. It does not cover the shade, the drawer, the control center,
a folder, `ContactForm`, or the browser `PreviewHeader`, which sits outside the
clip.

**Why:** a brief that says "the visuals are unchanged in the e2e screenshots"
asks for proof that no suite gives. Running the spec also overwrites tracked
docs files.

**How to apply:** say so plainly in the report. Name the honest substitute: a
spec that asserts the computed style of the settled state, or a manual diff of
regenerated `docs/screenshots/` against HEAD. Running the spec belongs to the
lane that holds port 4173. Related: [[transition-utility-overrides-duration]].
