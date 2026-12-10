# LDE.7 — Listening Mirror Wrapped

An annual listening story for the owner, made from the private vault. It is
built for a phone first and shown full screen, one story at a time. It reads
the existing owner-only `lde_wrapped` RPC (LDE.5,
[PROJECTIONS.md](PROJECTIONS.md)) and the coverage report. No migration, no
new RPC and no production change.

Screenshots (synthetic data, Pixel 7 viewport):
[wrapped-review/](wrapped-review/README.md).

## 1. Where it lives

- **Self → Wrapped**, directly under the hero. It appears only when the
  Listening Vault flag is on (*Compare only* or *Vault*) and is
  loaded with the vault bridge. With the flag off (the default), no Wrapped
  code is loaded at all.
- Self's own statistics are unchanged. In *Compare only* they still come
  from the snapshot shown on screen; Wrapped is a separate experience.
- The entry shows one card per year with a Wrapped, newest first. The
  current year is tagged *So far*. Tapping a card opens the player.

## 2. The player

A full-screen dialog (`role="dialog"`, `aria-modal`). On a phone it covers
the screen; on a larger screen it is a phone-shaped stage.

- Progress bars, with automatic advance every 7 s. Advance pauses while a
  finger is held down, with the pause button, and when the tab is hidden.
  It never advances on its own with *reduce motion* on.
- Tap the right side for next and the left side for previous. Swipe sideways
  to move, swipe down to close. Arrow keys, Space and Esc work, and focus
  stays inside the dialog.
- *Back* closes it. One history entry is pushed (`{ wrapped: true }`, same
  URL), and it carries no data.
- The last story offers *Watch again*, *Close* and the other years.

Stories, in order (a story without data is left out, never shown empty):

| Story | Content |
|---|---|
| Introduction | The year, set large, with a month strip of what the vault holds and the honest framing (§3) |
| Listening time | Measured hours or minutes. Shown only when measured (§3) |
| Plays | Plays, days with music, longest run |
| Your number one | Top artist, plays, days, share of plays |
| Top artists / songs / albums | **Top 5** each, never a long ranking |
| Discoveries | Artists and songs new *on record* that year, with five of them |
| Where it begins | Instead of discoveries, in the first year on record |
| Your rhythm | Peak hour on a 24-hour dial, peak weekday |
| Your biggest month | Top month and its plays, longest streak |
| How this was made | Month coverage, plays per source, and every caveat that applies |
| The end | Replay, close, other years |

## 3. Honesty rules (tested in `scripts/lde-wrapped.test.mjs`)

The framing is decided from the coverage report:

| Situation | Title | Said beside it |
|---|---|---|
| Every elapsed month recorded | *Your 2024 in music* | — |
| Some months missing | *2025, as recorded* | "Your vault holds January–December, except February. Missing months are unknown, not silent." |
| Current year | *2026 so far* | "Through 10 December." |
| Only the Companion recorded the year (or the whole vault) | *2026, as your phone heard it* | "Companion has recorded your plays since 3 December. This is not your complete listening history." |

- **Companion-only data is never the owner's history.** It never gets the
  *Your year in music* title. There is no discoveries or "new to you" story,
  and shares read "of your plays on record", not "of all your plays". The
  entry adds a note when the whole vault is Companion data.
- **Unknown duration is absent, never zero.** With no measured time, the
  time story is left out and the plays story says so. With partial measurement
  the time story says *You spent at least…* and gives the measured share.
  Nothing is estimated, and "full days" are rounded down.
- **Incomplete years.** Missing months are named or counted, and the method
  story says they count as unknown, not as silence. Wording switches from
  "this year" to "on record".
- **Unreconciled sources.** If more than one source recorded plays in some
  months (`months_with_multiple_sources`), the plays and method stories say
  those plays aren't reconciled yet and may be counted twice. The model never
  deduplicates or adjusts counts itself.
- **Indeterminate plays** (too short to judge) are reported as not counted.
- **The first year on record** gets *Where it begins* rather than a
  discoveries count, because everything in it would be "new".

## 4. Privacy and consistency

- **Owner only.** Wrapped reads only through the reviewed owner client:
  `client.wrapped(year)` and `client.coverage()`. The owner client is the only
  file that names `lde_wrapped`, and its allowlist gained exactly that read.
  `wrapped.js` and `wrapped-model.js` name no RPC and make no request.
- **No persistent cache.** Responses live only in memory: the owner client's
  5-minute in-memory cache and the view's state. Nothing goes to storage,
  cookies, Cache Storage or the URL. The privacy guard enforces this.
- **Session isolation.** Any session change (sign-out, another owner, a
  lost session) closes the player and drops everything read. A read that
  was in flight when the session changed is discarded (`superseded`).
- **One projection.** The year list fixes the projection (build, run and
  hash). The coverage report and every year's document are read with that
  projection, and the owner client refuses a response from another. If the
  statistics change meanwhile (`projection_mismatch`), the view re-reads the
  list and the coverage once and retries from the new projection, so two
  projections are never mixed.
- **Privacy-preserving artwork.** Only raster images bundled with this site
  (`assets/`, same origin, no query) are used. Everything else gets a
  generated aura: two hues and the initials, derived from the name. Nothing is
  requested from a third party, not even the snapshot's CDN covers.
- **Escaping.** Every name is escaped. Inline styles carry numbers only
  (tested).

## 5. Files

| File | Role |
|---|---|
| `js/listening-data/wrapped-model.js` | Pure: document plus coverage, turned into framing and stories (honesty rules) |
| `js/listening-data/wrapped.js` | Self entry, player, rendering, projection binding |
| `css/wrapped.css` | Entry and player styles. Per-story compositions; `prefers-reduced-motion` honoured |
| `js/lde/owner-client.js` | `wrapped(year, { projection })`; `lde_wrapped` added to the read allowlist |
| `js/listening-data/app-bridge.js` | `mountWrapped` |
| `js/app.js` | `mountSelfWrapped`, under the hero, flag-gated |
| `scripts/lde/fixtures/wrapped-synthetic.mjs` | Synthetic documents and coverage (invented names) |
| `scripts/lde-wrapped.test.mjs` | Model, rendering, artwork and projection/session tests |

## 6. Not done, or not claimed

- Not validated on a real device or with real data. The screenshots are
  from a headless browser with synthetic data.
- No share or export image (that would mean producing a file from private
  data; it needs a separate decision).
- No server change: the document shape is LDE.5's. Its "busiest day" isn't
  shown.
