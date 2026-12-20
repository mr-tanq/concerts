import { countryCode } from "./concert-countries.js?v=world-search-20261012";
import { sameSearchConcert, searchKey } from "./concert-search-model.js?v=festival-browse-20261031";

function required(value, label) {
  const text = String(value || "").trim();
  if (!text || text.length > 200) throw new Error("Enter " + label + " (up to 200 characters).");
  return text;
}

export function manualArchiveRecord(input, { today, id, now }) {
  const artist = required(input.artist, "an artist");
  const date = String(input.date || "");
  const parsed = new Date(date + "T12:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date || date > today) {
    throw new Error("Enter a valid date, today or earlier.");
  }
  const venue = required(input.venue, "a venue");
  const city = required(input.city, "a city");
  const code = countryCode(input.country);
  if (!code) throw new Error("Enter a recognised country name or country code.");
  const country = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
  const seen = new Set([searchKey(artist)]);
  const supportingArtists = String(input.support || "").split(";").map(s => s.trim()).filter(Boolean).filter(name => {
    const key = searchKey(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (supportingArtists.length > 50 || supportingArtists.some(name => name.length > 200)) {
    throw new Error("Enter up to 50 additional artists, separated by semicolons.");
  }
  const notes = String(input.notes || "").trim();
  if (notes.length > 2000) throw new Error("Keep the note under 2,000 characters.");
  const sourceUrl = String(input.url || "").trim();
  if (sourceUrl) {
    let url;
    try { url = new URL(sourceUrl); } catch { throw new Error("Enter a valid source URL."); }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Use a public HTTP or HTTPS source URL.");
    }
  }
  return {
    id: "archived-manual-" + id, artist, supportingArtists,
    lineup: [artist, ...supportingArtists], date, endDate: date,
    venue, venueFamily: venue, city, country, isFestival: false, festivalName: null,
    image: null, urls: sourceUrl ? [sourceUrl] : [], genreHints: [],
    notes: notes || null, rating: null, source: "manual", sourceId: null,
    importedFromPlannedId: null, addedAt: now,
  };
}

function eventIdentity(c) {
  // The Athens room appears as both six d.o.g.s and 6 D.O.G.S. in listings.
  const venue = /^(six|6) (d o g s|dogs)$/.test(searchKey(c.venue)) ? "six dogs" : c.venue;
  return { ...c, venue };
}

// Runs against the current remote archive on every transaction retry, not
// against the potentially stale list shown when the form was opened.
export function appendManualArchiveRecord(archive, record, now) {
  if (!Array.isArray(archive?.concerts)) throw new Error("Archive unavailable. Nothing saved.");
  if (archive.concerts.some(c => c.id === record.id)) return; // same save retried
  if (archive.concerts.some(c => sameSearchConcert(eventIdentity(c), eventIdentity(record)))) {
    throw new Error("This concert is already in your Archive.");
  }
  archive.concerts.push(record);
  archive.concerts.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  archive.meta = { ...archive.meta, totalConcerts: archive.concerts.length, lastUpdated: now };
}

export function openArchiveAdd({ root, today, save, onSaved, trigger }) {
  const doc = root.ownerDocument;
  const veil = doc.createElement("div");
  veil.className = "veil";
  veil.innerHTML = `<form class="panel" role="dialog" aria-modal="true" aria-labelledby="archive-add-title">
    <h2 class="lede" id="archive-add-title">Add a past concert</h2>
    <div class="field"><label for="archive-add-artist">Artist</label><input id="archive-add-artist" name="artist" required maxlength="200"></div>
    <div class="field"><label for="archive-add-date">Date</label><input id="archive-add-date" name="date" type="date" required></div>
    <div class="field"><label for="archive-add-venue">Venue</label><input id="archive-add-venue" name="venue" required maxlength="200"></div>
    <div class="field"><label for="archive-add-city">City</label><input id="archive-add-city" name="city" required maxlength="200"></div>
    <div class="field"><label for="archive-add-country">Country</label><input id="archive-add-country" name="country" required maxlength="100"></div>
    <div class="field"><label for="archive-add-support">Other artists you saw (optional; separate with ;)</label><input id="archive-add-support" name="support"></div>
    <div class="field"><label for="archive-add-url">Source link (optional)</label><input id="archive-add-url" name="url" type="url" maxlength="2000"></div>
    <div class="field"><label for="archive-add-notes">Memory (optional)</label><input id="archive-add-notes" name="notes" maxlength="2000"></div>
    <p class="status" role="status" aria-live="polite"></p>
    <div class="act-row">
      <button type="button" class="plain-act" data-cancel>Cancel</button>
      <button type="submit" class="plain-act is-primary">Add to Archive</button>
    </div>
  </form>`;
  root.replaceChildren(veil);
  const form = veil.querySelector("form");
  form.elements.date.max = today;
  const status = form.querySelector(".status");
  const cancel = form.querySelector("[data-cancel]");
  const submit = form.querySelector("[type=submit]");
  const id = globalThis.crypto.randomUUID();
  let saving = false;
  const close = () => {
    if (saving || !veil.isConnected) return;
    veil.remove();
    trigger?.focus();
  };
  cancel.addEventListener("click", close);
  form.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "Tab") {
      const inputs = [...form.querySelectorAll("input, button")].filter(x => !x.disabled);
      if (e.shiftKey && doc.activeElement === inputs[0]) { e.preventDefault(); inputs.at(-1)?.focus(); }
      if (!e.shiftKey && doc.activeElement === inputs.at(-1)) { e.preventDefault(); inputs[0]?.focus(); }
    }
  });
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (saving) return;
    let record;
    try {
      record = manualArchiveRecord(Object.fromEntries(new FormData(form)), {
        today, id, now: new Date().toISOString()
      });
    } catch (error) {
      status.className = "status bad";
      status.textContent = error.message;
      return;
    }
    saving = true;
    for (const control of form.elements) control.disabled = true;
    status.className = "status";
    status.textContent = "Adding to the Archive…";
    try {
      const archive = await save(record);
      const open = veil.isConnected;
      if (open) veil.remove();
      onSaved(archive, open ? record.id : null);
    } catch (error) {
      status.className = "status bad";
      status.textContent = error.message || "Could not save. Please try again.";
      for (const control of form.elements) control.disabled = false;
      saving = false;
      submit.focus();
    }
  });
  form.elements.artist.focus();
}
