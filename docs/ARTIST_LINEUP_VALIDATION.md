# Artist lineup validation — first stage

The support carousel previously consumed raw publisher labels and deduplicated
only by literal normalized spelling. Shared, pure billing helpers now normalize
explicit compound support labels and evidence-scoped aliases. Names of unrelated
artists and listening-history identities are unchanged.

Verified publisher evidence:

- MOJO: https://www.mojo.nl/concerten/nothing-but-thieves — distinct Gang of Youths and Tom A. Smith billing on 15/16 January 2027. A compound label does not establish an individual stage time.
- Baroeg: https://baroeg.nl/productie/oh-hiroshima-torzs/ and Zik-Zak: https://zik-zak.be/agenda/oh-hiroshima-swe-torz-hun/ — the latter's body identifies TÖRZS even though its title says Törz.
- Muziekgieterij: https://muziekgieterij.nl/event/igorrr-secret-chiefs-3-fange-2027-04-02/ — Secret Chiefs 3.
- De Theaterbakkerij: https://www.theaterbakkerij.nl/voorstelling/bob-dylan-band-undercoversessie/ — explicitly labelled Undercoversessie; not evidence of an original Bob Dylan appearance.

The alias rules are scoped to the relevant headliner (except the existing Sons
of Town Hall correction). We never apply arbitrary fuzzy matching, strip
ordinary conjunctions, merge listening identities, or fetch paid metadata.
Existing cached artist photos may be reused through verified spelling variants;
a missing trustworthy photo remains missing.

Explicit tribute billing is excluded from automatic original-artist discovery,
including old neutral catalogue records, and the support carousel. Festival
bills are not excluded wholesale. A saved Going record is not silently removed:
the Going hero and night sheet show a warning. A user can still decide what to
do with it. No existing records, tickets, dismissals or history are rewritten.

This is a deterministic first stage, not universal performer verification.
Ambiguous unmarked tribute listings, arbitrary misspellings, and new artist
images require further source evidence. Regression fixtures cover the reported
cases, preserved plans, legitimate names, timetable handling and cached
catalogue exclusion. No external API requests are made by these tests.
