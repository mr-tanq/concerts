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
- **Stencils on walls (third pass, 11 December 2026).** The owner asked for
  street stencil art "in the spirit of Banksy". This means the technique and
  the restraint, never a copy of any artist's work. Each story is sprayed on a
  wall: whitewashed plaster, grey concrete, charcoal or the night (no brick: the owner preferred plain walls). The palette is
  black and white with one red, used only where it matters. Headliners use a
  cut stencil face (Big Shoulders Stencil), human sentences a freehand spray
  marker (Permanent Marker), and facts a stencilled typewriter (Special Elite).
  Every edge carries overspray. The numbers spray in, and red drips run from
  the names. Artist photos are cut down to two tones. Real covers are
  wheat-pasted posters, in their own colours. A stencil layer at the end of
  `css/wrapped.css` re-points the print variables, so the structure below
  still holds.
- **(Before that) a riso poster run per year** (second pass, after the owner found the
  first "wall" look too close to the old one). Every year is printed in its
  own pair of fluorescent inks plus black on off-white paper (`inkSet(year)`,
  six sets; *All years* uses the first). Each story is printed on paper, on
  one ink, or on black (`PRINT` in the view), so the deck changes colour as it
  plays. The inks overprint (multiply), the halftone dot fields are CSS
  gradients, and the big type is slightly misregistered against the second
  ink. Headliners are heavy uppercase grotesque, sentences are serif italic,
  facts are mono. Stories land with a short "poster slap" (scale and settle),
  and reduced motion gets a plain swap. No blur and no glow.
- **Generated riso portraits** instead of colour auras. Each portrait is a
  halftone field in one ink, two or three cut shapes in the other with
  stencil bridges, and a tag of initials, all derived from the name
  (`stencil()` in the model, SVG in the view). The portraits are
  deterministic, made of numbers, never an image and never a real person.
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
- The entry shows *All years* first (only when there is more than one year),
  then one small poster per year in that year's inks, tagged *In record* or
  *So far*. Tapping one opens the player.

## 2. The player

A full-screen dialog (`role="dialog"`, `aria-modal`). On a phone it covers
the screen; on a larger screen it is a phone-shaped stage.

- **Transitions.** Each story lands like a poster slapped on a wall (a short
  scale-and-settle), and its lines are cut in, staggered, with no blur. Reduced motion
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
| Introduction | The year as a two-ink headliner, the honest title (§3), the tagline for a complete year, the month ruler |
| Your rhythm | A 24-hour dial with the peak hour inked. "Most often, around 10 pm." / "Fridays most of all.", and an opening-hours plate |
| Days with music | One tally mark per day with music, in fives. "Music on 351 days.", the share of the year (complete years only), plays and the longest run |
| Listening time | Measured hours, "at least" when partly measured. Tape covers the unmeasured share. Only when measured (§3) |
| New on record / Where it begins | A *Fresh ink* sign, the count and five new names. In the first year on record: *First print*, with no discoveries claimed |
| Albums you stayed with | Five paste-ups, the first one large |
| The songs you returned to | A taped setlist |
| On repeat | The top-five song with the most plays per day it was played, as raw counts ("212 plays on 53 days"), with its name printed again and again, fading |
| Your five | A countdown in credits, 5 → 2. The number one is veiled: *Next.* |
| Number one | The riso portrait, a round *Played … times* sticker, plays on how many of your days, and its share |
| The constant | Only when an artist of the five was present on more days than the number one: "Not the most played. The most present." |
| Peak month | The twelve months in outline, with the fullest filled and circled |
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

## 3b. All years

A deck over the whole record, opened from the first card of the entry. It is
offered only when the vault holds more than one year. It is built by
`buildAllTime()` in the model from figures that are already exact, so nothing
is estimated:

- `client.stats("year")`: per-year plays, days with music, measured time and
  sources. Totals are sums of these (a day belongs to one year, so days add
  up).
- `client.top(kind, "all", 5)` for artists, songs and albums of the whole
  record, with first and last day.
- `client.top("artist", year, 1)` for each year's number one.

All of these reads use the same projection as the year list, with the same
single retry on `projection_mismatch` as a year's deck.

| Story | Content |
|---|---|
| Introduction | The number of years as a headliner, the span, and one bar per year (hatched when the year is only partly on record, a hairline for the year in progress) |
| The long count | Plays on record, days with music, years. Hours only as "at least" when partly measured, with the measured share and the overlap months stated |
| Year by year | Only with more than one year: a skyline of plays per year. "2024 was the fullest." |
| Number ones | Only with more than one year: each year's number one. "Velvet Arcade topped 3 years." or "A different number one, every year." |
| Artists, songs, albums of your record | The first as a poster with its portrait, the next four as a list with plays |
| The long run | The top artist whose first and last play are furthest apart, only when that crosses years: "Still with you." from and to |
| The end | "The record isn't finished." while the current year is on it, otherwise "That's the record, so far." |
| Liner notes | Sources with their first and last month, each year marked *partial* or *so far*, numbered caveats |

A Companion-only vault is never called the whole history here either: its
title is "Everything your phone has heard", with "This is not your complete
listening history."

## 3c. Encore: the concert archive next to the record

The Listening Mirror already keeps the owner's concert diary (`data/archive.json`)
and where artists come from (`data/artist-origins.json`). The Year in Record now
puts them next to the listening record, as an *Encore* right before the ending:

| Story | Content |
|---|---|
| Nights out | Tour dates on the back of a gig poster: every show of the year (up to eight, then "+ N more"), with artists on stage, festivals, cities and countries |
| Seen live, played back | Ticket stubs: artists you saw that year and how many times you played them that year |
| After the show | The biggest rise in plays from the calendar month before a show to the month after, as exact counts ("41 plays the month before, 163 the month after") |
| On stage, by country | Passport stamps: the countries of the artists you saw, with unknown origins counted as unknown |
| All years: nights out | Nights out since the first show, the first ticket, seen most, your room (the venue), the busiest year |
| All years: your record, live | Your top ten artists of all time, and how many times you've seen each live |
| All years: on stage, by country | As above, over the whole archive |

Added on 11 December 2026:

| Story | Content |
|---|---|
| The route | The year's cities in the order you went, as stops on a dotted line (not to scale; no distances are claimed) |
| The song you waited for | From a night's setlist, the song you played most that year: "one of 8 songs that night. You played it 212 times this year." When the setlist has at least 8 songs, it also names the most-played song of theirs that wasn't on the night |
| From the stage | A song from a night's setlist whose first play on record came 1–60 days after the show (at least 5 plays since). Shown only when the vault was recording in the show's month and the two months before, so "first" can't be a gap |
| Next on the bill | The current year (and *All years*) ends with your planned shows after today, how many in the next twelve months, and how many with a ticket in hand |
| All years: your room | The venue of most nights: nights, first and last visit, artists on its stage, the years |

Setlists are setlist.fm's, and only `matchType: "exact"` is used: a setlist
from another night of the tour never stands in for yours. Song titles match
after dropping "(Live …)" and " - Remastered"-style tails. The yearly *Nights
out* also names the venue of most nights when there was more than one there.

Rules (tested):

- Only shows on or before today count. A planned show is not a night out.
- Who was seen follows the archive: the curated `seenArtists` when set,
  otherwise everyone on the bill (the archive's own rule, `archive-stats.js`).
- Artists match the listening record by name only (lowercase, no accents,
  single spaces: the archive's `artistKey`), or by an explicit alias
  (`ARTIST_ALIASES`, the same list as `js/identity.js`: Last.fm's "Gonzales"
  is the archive's "Chilly Gonzales"). The plays of an artist's two names add
  up. Nothing looser: "Muse" never matches "Museum". A test keeps the list in
  step with `identity.js`.
- *After the show* is shown only when both months are on record in the vault,
  and only for a rise to at least 5 plays. Overlap months are flagged.
- An artist without a known origin is not placed in any country, and the
  count of unknown origins is stated.
- A story without data is left out. A year with no shows has no encore.
- The liner notes say where it comes from.

Data: the view gets the archive and origins from the app (`live` option of
`mountWrapped`, filled by `wrappedLiveData()` in `app.js`: the same public
data the app already shows; no new request). Plays come from the owner client,
bound to the deck's projection: `client.top("artist", year, 500)` and
`client.top("artist", "YYYY-MM", 500)` for the months around each show
(500 is the server's bound; above it the notes say so). Without an archive no
extra read is made.

## 3e. Wall pieces (December 2026)

Thirteen stencil illustrations sit on the walls behind the text of some
stories: a hand with a spray can (intro), an hourglass (time), a record with a
repeat arrow (on repeat), a crowd (your five), a cassette (the mixtape), the
season emblems (seasons), a dog in headphones (most loyal), a gramophone
(musical age), a lighthouse and a paper plane (home and away), a microphone
under a spotlight (nights out), a ticket (all years' nights out), a tour van
(the route) and headphones on a nail (the end).

- The owner made them with ChatGPT from prompts written for the deck:
  original stencil illustrations, no real person, no logo, no copy of any
  artwork or of any Banksy piece.
- They are bundled with the site (`assets/wrapped/stencils/*.webp`, 640 px,
  about 1.5 MB in all, each loaded only when its story shows) and placed by CSS
  (`.wr-mural`), behind the text, in the part of the story that is free. The
  view adds an empty, `aria-hidden` element; no image is requested from
  anyone else.
- Artist portraits are unchanged: a bundled photo, else the generated stencil.
  An illustration never stands for a real artist.

## 3f. Listening time, only when it means something

The time story shows measured listening time only. Imports such as Last.fm
carry no durations, so in a year where only the Companion measured plays,
"at least 6 hours" was 1% of the year and grew every day. The story is now
shown only when at least half of the year's plays were measured
(`TIME_MIN_SHARE`); otherwise the liner notes say how much was measured and
that no total is shown.

## 3d. Time and place (December 2026)

Six additions the owner chose. Each story appears only when there is enough
to say something true; otherwise it is left out.

| Story | What it says | Source | Shown when |
|---|---|---|---|
| The year as a mixtape | Each month's most played song, on a cassette J-card (Side A Jan–Jun, Side B Jul–Dec) | `client.top("track", "YYYY-MM", 1)` per month on record | 4 or more months have a song |
| Seasons | The most played artist of winter, spring, summer and autumn | `client.top("artist", "YYYY-MM", 50)` per month on record | 2 or more seasons with 2 months on record |
| Most loyal (year and all years) | The longest run of consecutive weeks with at least one play | `client.weeklySeries(0, 100)`: the 100 most played artists of all time | a run of 4 weeks or more |
| Musical age | "2024 sounded like 2016": the plays-weighted median release year | `client.top("track", year, 20)`, release years from Apple Music, else MusicBrainz | 5 or more songs dated |
| Home and away (year and all years) | The share of plays by artists from Greece and from elsewhere | `client.top("artist", …, 30)`, countries from the concert archive's origins, else MusicBrainz | the country is known for 60% of those plays |
| Sound | A 30-second preview of the song a story is about | Apple Music previews | only after the owner turns the sound on |

Rules (tested):

- A month off record is left blank on the tape and in its season; it is never
  read as silence. Winter is January, February and December of the same year.
- A season leader missing from a month's full list (50 artists) is counted
  "at least".
- Weeks run Sunday 12:00 UTC to Sunday (the weekly series' basis). A week off
  record breaks a run; a run may cross the new year in *All years*.
- Musical age names how many songs were dated, and that the year is the
  earliest release listed (a reissue can make a song look younger). Release
  years later than the deck's year are ignored.
- Home and away states the share of plays whose artist's country is known.
  The country rule is the one of `scripts/fetch-artist-origins.mjs`: the top
  MusicBrainz result only, exact name, score 90 or more. A wrong country is
  worse than none. "Home" is Greece (`WRAPPED_HOME` in `app.js`), the owner's
  country; it is not `config.json`'s map location.
- Catalogue lookups have 2.5 seconds when a deck opens. What arrives later is
  remembered on the device and appears the next time; the deck never waits
  longer.
- Sound is off by default and the choice is kept in memory only. It plays on
  the song stories (top songs, on repeat, the mixtape, the song you waited
  for, from the stage), fades in, pauses with the deck (pause, hold, a hidden
  tab) and stops on close. Only `https` previews from
  `audio-ssl.itunes.apple.com` are played (`isPreviewURL`).

## 4. Privacy and consistency

- **Owner only.** Wrapped reads only through the reviewed owner client:
  `client.wrapped(year)` and `client.coverage()`, plus `client.stats()` and
  `client.top()` for *All years*, the encore and time and place, and
  `client.weeklySeries()` for *Most loyal* (all already in the owner client's
  allowlist). The concert archive and artist origins are the site's
  own public data, handed in by the app; the view requests nothing itself. The owner client is the only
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
- **Artwork.** Artist photos are the raster images bundled with this site
  (`assets/`, same origin, no query), printed as riso duotones.
- **Album and song covers (owner's decision, 11 December 2026).** The owner
  chose real covers over keeping their listening private from the catalogues.
  For an album or song without a bundled image, the app looks the cover up
  with its existing public lookup (`js/artwork-lookup.js`, the same one Mirror
  uses): iTunes Search, then MusicBrainz and Cover Art Archive (queued at one
  request a second). Results, misses included, are remembered on the device.
  This sends the album, song and artist names to Apple or MusicBrainz, and
  nothing else: no account, no counts. The view never calls them itself. It
  gets an injected `coverFor()` and accepts only `https` images from
  `isN-ssl.mzstatic.com` or `coverartarchive.org` (`isCoverURL`). The cover
  replaces the generated portrait only once it has loaded, in its own colours.
  Covers are looked up as soon as a deck opens, so they're ready when their
  story comes. Without a cover, the riso portrait stays.
- **Song facts and artist countries (same decision).** For musical age, the
  sound and home and away, the app sends song and artist names, and nothing
  else, to Apple (iTunes Search) and MusicBrainz through `js/artwork-lookup.js`
  (`findSongInfo`, `findArtistCountry`; queued at one MusicBrainz request a
  second; answers and misses remembered on the device). The view gets them as
  injected `songFor()` and `countryFor()`. Concert origins already in the
  archive are used first. Apple's Search API may refuse browser requests
  (CORS); then release years come from MusicBrainz and there is no sound.
  This has not been checked against the live services from here.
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
| `scripts/lde/fixtures/wrapped-synthetic.mjs` | Synthetic documents, coverage and all-years statistics (invented names) |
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
  rest of the site (Inter now also in weights 700–900 for the headliners). Self-hosting them is a separate, site-wide decision.
- No server change: the document shape is LDE.5's. Its "busiest day" isn't
  shown.
