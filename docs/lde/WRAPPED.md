# LDE.7: The Year in Record (Listening Mirror's Wrapped)

An annual listening story for the owner, made from the private vault. It is
built for a phone first and shown full screen, one story at a time. It reads
the existing owner-only `lde_wrapped` RPC (LDE.5,
[PROJECTIONS.md](PROJECTIONS.md)) and the coverage report. No migration, no
new RPC and no production change.

Screenshots (synthetic data, Pixel 7 viewport):
[wrapped-review/](wrapped-review/README.md).

## 0. The idea (December 2026 redesign)

The first version had the shape of every other year-in-review: blurred
gradients, glowing orbs, a scoreboard order and the method story at the end.
The owner asked for something of our own: premium, minimal, artistic, easy to
use, and not a copy of Spotify. A small team reviewed it: a UI and motion
developer, a psychologist, a brand strategist, a social media strategist and a
street artist (working "in the spirit of" stencil art, without copying any
artist's work). The result:

- **Name and line.** *The Year in Record*, with the line "Everything on
  record. Nothing guessed." "On record" was already the honesty language;
  now it is the brand. The internal module names (`wrapped*.js`) are
  unchanged.
- **One wall per year.** Soot, bone paint and one ember accent, used only on
  the one thing each story is about. Static grain, no blur and no glow.
  Serif italic is used for human sentences and mono for facts.
- **Generated stencil portraits** instead of colour auras. Each portrait is a
  halftone field, two or three cut shapes with stencil bridges, a tag of
  initials and a few drips, all derived from the name (`stencil()` in the
  model, SVG in the view). The portraits are deterministic, made of numbers,
  never an image and never a real person. Only the number one drips in ember.
- **The month ruler** is the signature mark. It shows solid for on record,
  hatched for a gap, outlined for not on record, and a hairline for still to
  come. It appears on the intro and in the liner notes. Coverage stays
  visible instead of sitting in a footnote.
- **An emotional arc, not a scoreboard** (peak–end rule). The order is:
  threshold, something recognisable, presence before volume, what was new,
  the records you stayed with, a countdown to the number one (the peak),
  loyalty after it, the fullest month, a calm ending, and then the liner
  notes as a coda.
- **Copy describes, never diagnoses.** It avoids "loudest", "night owl",
  "only", "a good start" and false precision. The copy is tested.

## 1. Where it lives

- **Self → The Year in Record**, directly under the hero. It appears only
  when the Listening Vault flag is on (*Compare only* or *Vault*) and is
  loaded with the vault bridge. With the flag off (the default), none of its
  code is loaded.
- Self's own statistics are unchanged.
- The entry shows one small "wall" per year: the year in stencil type (the
  latest in ember), *In record* or *So far*. Tapping one opens the player.

## 2. The player

A full-screen dialog (`role="dialog"`, `aria-modal`). On a phone it covers
the screen; on a larger screen it is a phone-shaped stage.

- **Transitions.** Each story is a page turned (a `clip-path` wipe, 640 ms)
  and its lines are cut in, staggered by 90 ms with no blur. Reduced motion
  gets a plain swap.
- **Pace.** Each story's time follows how much it says: 5–12 s
  (`storyDuration`). Advance stops at *the end*, and the liner notes are read
  at one's own pace. Advance pauses when a finger is held down (which also
  hides the chrome: a clean frame for a screenshot), with the pause button
  (a *Paused* label shows), and when the tab is hidden. With *reduce motion*
  on, it never advances on its own and says "Tap the right side to continue".
- **Moving.** Tap the right two thirds for next and the left third for
  previous. Swipe sideways to move, swipe down to close. Use the arrow keys,
  Home/End, Space (pause, anywhere but on a button) and Esc. Focus stays
  inside the dialog. A first hint ("Tap for next · hold to pause") is shown
  for 3 s and kept in memory only.
- **The folio** shows `04 / 13`. Story names are given to screen readers in
  each story's label, so the heading isn't repeated on screen.
- **A small mark** (*The Year in Record · 2024*) sits at the bottom of every
  story inside the screenshot-safe area. The key content sits between about
  13% and 82% of the height.
- *Back* closes it. One history entry is pushed (`{ wrapped: true }`, same
  URL), and it carries no data.

Stories, in order (a story without data is left out, never shown empty):

| Story | Content |
|---|---|
| Introduction | The year sprayed on the wall, the honest title (§3), the tagline for a complete year, the month ruler |
| Your rhythm | A 24-hour dial with the peak hour in ember. "Most often, around 10 pm." / "Fridays most of all.", and an opening-hours plate |
| Days with music | One tally mark per day with music, in fives. "Music on 351 days.", the share of the year (complete years only), plays and the longest run |
| Listening time | Measured hours, "at least" when partly measured. Tape covers the unmeasured share. Only when measured (§3) |
| New on record / Where it begins | A *Wet paint* sign, the count and five new names. In the first year on record: *First coat*, with no discoveries claimed |
| Albums you stayed with | Five paste-ups with torn edges |
| The songs you returned to | A setlist taped to the wall |
| On repeat | The top-five song with the most plays per day it was played, as raw counts ("212 plays on 53 days"), with its name sprayed again and again |
| Your five | A countdown in credits, 5 → 2. The number one is veiled: *Next.* |
| Number one | The stencil portrait with an ember drip, a *Played here … times* plaque, plays on how many of your days, and its share |
| The constant | Only when an artist of the five was present on more days than the number one: "Not the most played. The most present." |
| Peak month | The twelve months on the wall, with the fullest circled in ember |
| The end | "That was 2024." (or "2026 isn't over." / "A first chapter."), a roller over the year with a ghost of the number one, *Liner notes* and *Watch again* |
| Liner notes | The month ruler, sources with leaders, numbered caveats, a *Nothing guessed* stamp, *Watch again*, *Close*, other years |

## 3. Honesty rules (tested in `scripts/lde-wrapped.test.mjs`)

The framing is decided from the coverage report:

| Situation | Title | Said beside it |
|---|---|---|
| Every elapsed month recorded | *2024, played back* | "Everything on record. Nothing guessed." |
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
  (`assets/`, same origin, no query) are used, shown in greyscale. Everything
  else gets a generated stencil, derived from the name. Nothing is requested
  from a third party, not even the snapshot's CDN covers.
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
- No share or export image. That would mean producing a file from private
  data, so it needs the owner's decision. The social media review proposed a
  design for it: owner-initiated only, made on the device with canvas, shared
  with the Web Share API or downloaded, never uploaded, 1080×1920. Only names
  are on by default. Play counts, hours, share, peak hour and weekday are
  opt-in. Sources, coverage dates and timestamps are never included. It is
  **not built**.
- The fonts are the site's existing ones, loaded from Google Fonts like the
  rest of the site. Self-hosting them is a separate, site-wide decision.
- No server change: the document shape is LDE.5's. Its "busiest day" isn't
  shown.
