# Cleanup Notes — orphaned / superseded files

Compiled while working on the `qualify2-trust-content` branch (qualify/2 landing-page
trust-content work). **Nothing here has been changed or deleted.** This is a reference
list so you can clean up safely later. Verify each item against live ad destinations and
Vercel analytics before removing — some may still be used as fallbacks or in active tests.

## Added by the `qualify4-reduced-funnel` branch (reduced 3-step funnel, went live 2026-07)

The reduced funnel replaced qualify/4's old 4-step flow. The old step files were **kept in
place, not deleted**, so we can roll back qualify/4 to the 4-step flow instantly if the
reduced funnel underperforms. They are now orphaned (no inbound links — the landing points
at `step-1-dob`). See `qualify/4/REDUCE-FUNNEL-README.md` for full context.

| Path | Status | Suggested action before removing |
|---|---|---|
| `qualify/4/step-1-dob-citizen.html` | Superseded by `qualify/4/step-1-dob.html` | Rollback-only. Keep until the reduced funnel is proven, then delete. |
| `qualify/4/step-2-address.html` | Dropped from the reduced funnel | Same — rollback-only. |
| `qualify/4/step-3-income-employ.html` | Dropped from the reduced funnel | Same — rollback-only. |
| `qualify/4/step-4-contact.html` | Superseded by `qualify/4/step-3-phone-tcpa.html` | Same — rollback-only. **Note:** still has the TCPA checkbox + full field set; the reduced funnel removed the checkbox. |
| `_perf_funnel_head.py` (repo root) | One-off idempotent codemod (mobile-perf head tweaks) | Local one-off, not committed / not runtime. Safe to delete anytime. |

**Also note (follow-ups, not orphans):**
- **DOB→age reconciliation (next task):** a prior *dirty* prod deploy `2af3c4bc`
  ("feat(api/lead): add extended.age computed from DOB", not in git) was reverted; current
  `api/lead.js` has no `extended.age`. If age is wanted in Caliber, add it fresh in the repo.
- The reduced-funnel steps still use the shared `ub2_*` sessionStorage keys — fine (one funnel
  per session), but rename to `ub4_*` if qualify/4 ever needs isolated analytics.

---

## Added by the `ub-qualify0-tcpa-copy` branch (qualify/0 consent text, 2026-09-14)

No files became orphans. Only the text in `qualify/0/step-3-phone-tcpa.html` changed.
Items to examine later:

- **NBA mirror is out of sync.** CLAUDE.md says `qualify/0` mirrors NBA `apply/0`. NBA
  `apply/0/step-3-phone/index.html` still has "and that you are 18 years of age or older"
  and does not have the new last SMS sentence. The owner chose "UB only". Decide if NBA
  gets the same change, then update the "mirrors NBA apply/0" line in CLAUDE.md.
- **"By submitting" vs. optional checkbox.** The new last sentence says consent is given
  "by submitting". The checkbox is optional, thus a lead with a clear box records
  `consent.given: false`. The owner kept the text as-is. Examine this with the 10DLC reviewer.
- **Stale fallback text in `api/lead.js`.** If `consent_text` is empty, the server uses a
  default text that names "partners" and "email". `qualify/0` always sends the text, thus
  it does not use the default. Examine if other callers need it.

---

## Likely orphaned (no inbound links found in the repo)

| Path | Why it looks orphaned | Suggested action before removing |
|---|---|---|
| `qualify/3/` (full 3-step funnel) | Only references itself; not linked from the homepage, content pages, or `qualify/2`. Looks like an abandoned A/B variant of the funnel. | Confirm no Google Ads campaign points to `/qualify/3/`. If none, archive or delete. |
| `qualify/thank-you-v2/` | No inbound references found anywhere in the repo. | Confirm it isn't set as a conversion/thank-you destination in GTM or an ad. Then archive/delete. |
| `qualify/thank-you-v3/` | Same as above — no inbound references. | Same as above. |
| `qualify/index.html` (old 7-step single-page calculator) | Content pages and the homepage now link to `/qualify/2/`. This older standalone calculator appears superseded. | **Check carefully** — confirm no ad/email/bookmark still sends traffic to `/qualify/` before removing. If retained, consider a redirect to `/qualify/2/`. |

## One-off migration scripts (safe to keep, not runtime code)

These live in `scripts/` and were one-time codemods, not part of the served site. They don't
affect production but can be removed once you're confident they won't be re-run:

- `scripts/redirect_cta_to_qualify2.py`
- `scripts/replace_phone_numbers.py`
- `scripts/install_trustedform.py`
- `scripts/install_gtm.py`
- `scripts/install_inactivity_popup.py`

## Notes / things to double-check (not orphans, just worth a look)

- The five `/lp/*` paid landing pages submit their forms to `/qualify/thank-you/`, while the
  live `/qualify/2/` funnel posts to `/api/lead/`. Two different submission paths coexist —
  worth confirming both still match your current lead-capture setup. (Out of scope for this branch.)
- `vercel.json` has temporary (302) redirects `/qualify/submit` → `/qualify/thank-you/`. Confirm
  whether `/qualify/submit` is still referenced anywhere.

_Last updated while building the qualify/2 trust-content sections._

## PBX / Sparrow leftovers after the Caliber switch (2026-12-02, branch `ub-caliber-tracking-swap`)

The Sparrow DNI script tag and `data-sparrow-phone` attributes were removed from
`/qualify/2/`, `/qualify/5/`, `/qualify/thank-you-2/` and `/qualify/thank-you-5/`.
These pieces are now unused but were left in place on purpose, so a rollback is a
clean revert. Delete them only once the Caliber test is confirmed:

- Inline `window.Sparrow.setTag` / `Sparrow.enrich` calls on those 12 pages. They
  check for `window.Sparrow` first, so they do nothing now.
- `qualify/popup.js` DNI branch (`IS_DNI`, `data-sparrow-pool`). It is false on
  every page now, so the popup shows its own 813-820-4146 line everywhere.
- Hidden `dni=1` field on the step-4 pages. Still needed today: `api/lead.js` uses
  it to send funnel 2 and 5 leads to `/qualify/thank-you-2/` and `-5/`.
- `scripts/test-attribution-e2e.js` (tests the Sparrow flow).
- `/qualify/dni/` test clones still load Sparrow. They get no traffic.
- Cloudflare: the `sparrow-edge-inject` worker routes for `/qualify/2/*`,
  `/qualify/5/*`, `/qualify/thank-you-2/*`, `/qualify/thank-you-5/*` must be
  deleted at go-live (owner does this in Cloudflare).
