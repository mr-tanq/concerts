# Deep Listening · Ενιαία διαδικασία πρόβας, deployment, εισαγωγής και αναίρεσης

Η πρόβα διαβάζει το δικό σου export και επαναφέρει ένα δικό σου έμπιστο backup σε προσωρινό PostgreSQL χωρίς TCP. Δεν ζητά κλειδί Supabase, σύνδεση παραγωγής ή token. Μην ανεβάσεις κανένα αρχείο, screenshot, δείγμα, log ή report στο GitHub. Κράτησε κλειστή την καταγραφή του τερματικού.

## Προετοιμασία

1. Χρησιμοποίησε το checkout του δεύτερου PR. Κράτησε το ιδιωτικό υλικό στον εσωτερικό χώρο του Termux, έξω από κάθε Git repository και μακριά από shared storage, αυτόματο συγχρονισμό και κοινόχρηστα backups.
2. Χρειάζεσαι Node 20+, εργαλεία PostgreSQL, αρκετή μνήμη για το JSON και αρκετά GB ελεύθερα για το restore, τα indexes, τα προσωρινά αρχεία και το WAL. Για συγκρίσιμη μέτρηση χρειάζεται **server PostgreSQL 17**. Ο client pg_restore πρέπει να είναι τουλάχιστον της έκδοσης που έγραψε το backup. Το τρέχον πακέτο του Termux μπορεί να δώσει άλλη έκδοση. Σε αυτή την περίπτωση η μέτρηση είναι μόνο διαγνωστική.
3. Χρειάζεσαι πρόσφατο κρυπτογραφημένο backup του lde-backup.mjs, ηλικίας έως 24 ωρών, με private, public και lde και το αντίστοιχο manifest. Χρησιμοποίησε ήδη εγκεκριμένο backup, ένα UUID κατόχου, ενεργό m1-reviewed, ζώνη ώρας στο auto config και καθαρό baseline χωρίς Spotify ή ημιτελή batches. Η πρόβα βάζει μόνο το συγκεκριμένο UUID στο τοπικό auth shim. Αν λείπουν χρήστες, extensions ή ορισμοί, σταμάτησε και έλεγξε ιδιωτικά τη συμβατότητα. Μην απενεργοποιήσεις constraints ή RLS.
4. Έλεγξε ότι τα αρχεία είναι ακριβώς στα παρακάτω σημεία. Ο φάκελος export περιέχει τα αποσυμπιεσμένα αρχεία ενός export. Απόφυγε υποφακέλους. Σύγκρινε το πλήθος αρχείων και τις εγγραφές ανά έτος με το αρχικό αρχείο.

```text
~/deep-listening-rehearsal/vault.ldebak
~/deep-listening-rehearsal/vault.ldebak.manifest.json
~/deep-listening-rehearsal/export/Streaming_History_Audio_….json
~/deep-listening-rehearsal/export/Streaming_History_Video_….json
```

## 1. Τοπικός server PG17 και εργαλεία PG18

Από τη ρίζα του υπάρχοντος checkout χρησιμοποίησε το εγκεκριμένο commit του δεύτερου PR. Έλεγξε το SHA πριν από κάθε βήμα. Μετά το merge χρησιμοποίησε το αντίστοιχο εγκεκριμένο commit του main.

```bash
git fetch origin chatgpt/deep-listening-production-readiness &&
git switch --detach FETCH_HEAD &&
git rev-parse HEAD
```

Για συσκευή arm64 με το κανονικό Termux και πακέτο PostgreSQL 18, εγκατέστησε μία φορά τον ιδιωτικό server αν λείπει. Το script κατεβάζει τον επίσημο κώδικα PG17.12 και έξι patches του Termux για PG17, ελέγχει SHA-256 και μεταγλωττίζει τοπικά. Δεν τρέχει τον package builder του Termux, δεν αντικαθιστά το PG18, δεν ξεκινά υπηρεσία και δεν χρησιμοποιεί PRoot. Η εφαρμογή των patches ελέγχθηκε σε Linux. Η πραγματική μεταγλώττιση Android και το ακόλουθο τεστ πρέπει να πετύχουν στη συσκευή πριν χρησιμοποιήσεις ιδιωτικά δεδομένα.

```bash
(
  set -eu
  unset LDE_DATABASE_URL LDE_SUPABASE_URL LDE_SUPABASE_API_KEY LDE_ACCESS_TOKEN LDE_BACKUP_PASSPHRASE
  export TMPDIR="$PREFIX/tmp"
  if [[ ! -x "$HOME/.local/lde-pg17/bin/postgres" ]]; then
    pkg install clang make perl flex bison patch pkg-config curl bzip2 tar libuuid libandroid-shmem libandroid-execinfo openssl zlib
    bash scripts/lde/termux-pg17.sh
  fi
  export PG_BIN="$HOME/.local/lde-pg17/bin" LDE_XV_CLIENT_BIN="$PREFIX/bin" LDE_REQUIRE_PG=1
  "$PG_BIN/postgres" --version
  "$PREFIX/bin/pg_restore" --version
  node --test scripts/lde/db/spotify-rehearse.test.mjs
)
```

Απαιτούνται PG17 server με pgcrypto και uuid-ossp και PG18 client για backup του pg_dump 18. Αν η εγκατάσταση αποτύχει, σταμάτησε. Μην αλλάξεις checksum, έκδοση στο manifest ή το υπάρχον cluster. Το PG18 ως server παραμένει αποκλειστικά διαγνωστικό. Μην απομακρύνεις τα αρχεία από τη συσκευή.

## 2. Πρόβα χωρίς σύνδεση παραγωγής

```bash
(
  set -eu
  set +x
  umask 077
  unset LDE_DATABASE_URL LDE_SUPABASE_URL LDE_SUPABASE_API_KEY LDE_ACCESS_TOKEN
  export PG_BIN="$HOME/.local/lde-pg17/bin" TMPDIR="$PREFIX/tmp" LDE_RESTORE_BIN="$PREFIX/bin"
  vault="$HOME/deep-listening-rehearsal"
  chmod 700 "$vault"
  chmod 600 "$vault/vault.ldebak" "$vault/vault.ldebak.manifest.json"
  bash scripts/lde/termux-preflight.sh "$vault"
)
```

Αν διαθέτεις χωριστά εργαλεία, όρισε PG_BIN στον κατάλογο bin του server 17 και LDE_RESTORE_BIN στον κατάλογο του client 18 πριν εκτελέσεις το script. Δεν χρειάζεται να ξεκινήσεις υπηρεσία. Χρησιμοποίησε το πραγματικό, πρόσφατα μετρημένο μέγεθος pg_database_size σε MiB. Για την αύξηση κράτησε τουλάχιστον 30 MiB και χρησιμοποίησε μεγαλύτερη εκτίμηση αν χρειάζεται μέχρι την επόμενη αναθεώρηση από μετρημένη αύξηση Companion και των άλλων schemas. Αν δεν υπάρχει τεκμηριωμένο περιθώριο, δεν υπάρχει έγκριση. Βάλε UUID και συνθηματικό μόνο όταν ζητηθούν. Ούτε το ένα ούτε το άλλο γράφεται στο ιστορικό εντολών.

Το πρώτο βήμα είναι τοπική ανάλυση. Η επαναφορά και το migration γίνονται μόνο στο νέο cluster. Ο προσωρινός χώρος περιέχει αποκρυπτογραφημένα δεδομένα. Άφησε τη διαδικασία να τελειώσει με το Termux στο προσκήνιο. Αν το Android τερματίσει βίαια τη διαδικασία, έλεγξε ιδιωτικά για κατάλοιπα lde-pg-, lde-verify- και lde-restore- στον προσωρινό χώρο. Μην κοινοποιήσεις τα περιεχόμενα.

## Native Termux και PostgreSQL 18

Εκτέλεσε από το υπάρχον checkout στο κανονικό Termux, χωρίς PRoot. Το script δέχεται τον ιδιωτικό φάκελο ως πρώτο όρισμα. Χρησιμοποίησε το ήδη εγκατεστημένο PostgreSQL. Αν λείπουν εργαλεία, τα πακέτα είναι nodejs-lts και postgresql. Δεν χρειάζεται μόνιμος server. Μη διαγράψεις υπάρχοντα clusters. Μην αντιγράψεις αρχεία στο checkout.

Οι γραμμές stage δείχνουν πού βρίσκεται η πρόβα. Το initdb έχει όριο 120 s, η εκκίνηση server 60 s με εξωτερικό όριο 70 s και η δημιουργία βάσης 60 s. Η επαναφορά εμφανίζει διαδοχικά αποκρυπτογράφηση, client, στόχο, περιεχόμενα archive, SQL, ACL, συναλλαγή και καταμέτρηση. Η συναλλαγή μπορεί να διαρκέσει χωρίς νέα γραμμή. Ακολουθούν chunks, μονάδες αυτόματης επεξεργασίας, σελίδες rollback και cleanup.

| Στάδιο ή ένδειξη | Τοπικός έλεγχος |
|---|---|
| archive_verify | Ηλικία έως 24 ώρες, δικαιώματα, manifest και συνθηματικό. Το archive_client_too_old απαιτεί client τουλάχιστον της έκδοσης pg_dump. |
| extension_pgcrypto ή extension_uuid | Έλεγξε το εγγενές πακέτο PostgreSQL και τις βιβλιοθήκες του. Το pgcrypto είναι υποχρεωτικό. Μόνο στο διαγνωστικό 18, αν λείπει το uuid-ossp, το diagnostic_uuid_v4 χρησιμοποιεί το gen_random_uuid για τη συγκεκριμένη συνάρτηση. |
| supabase_shim ή auth_owner | Έλεγξε το τοπικό περιβάλλον και το UUID του μοναδικού κατόχου. |
| restore_transaction | Τα missing_role, missing_schema, missing_function και foreign_key δείχνουν ασυμβατότητα με το τοπικό shim. Μην παρακάμψεις ACL, RLS ή constraints. |
| restore_counts ή rollback_integrity | Σταμάτησε. Το αποτέλεσμα δεν επαληθεύτηκε. |
| timeout, storage_full ή shutdown_failed | Έλεγξε τοπικά διαθέσιμο χώρο και προσωρινές διεργασίες. Δεν διαγράφουμε κατάλογο με ενδεχομένως ενεργό server. |

Κωδικός εξόδου 1 σημαίνει αποτυχία. Ο κωδικός 2 μετά από ολοκληρωμένη πρόβα υποδηλώνει αποκλεισμό. Στο PostgreSQL 18 αναμένονται πάντα comparable=false, blocked=true και approval=false ακόμη κι αν ολοκληρωθούν όλα τα βήματα. Καμία διαδικασία δεν χορηγεί έγκριση.

## Ανάγνωση των αποτελεσμάτων

Τα μεγέθη είναι σε bytes. Διαίρεσε με 1.048.576 για MiB. Η προειδοποίηση αρχίζει στα 300 MiB, η διακοπή στα 400 MiB και η κρίσιμη κατάσταση στα 425 MiB. Ισχύει τυχόν χαμηλότερο όριο του server. Το generic δείχνει τις δύο προβλέψεις του livePlan. Το components αναλύει τη δεύτερη πρόβλεψη σε βάση, νέες εγγραφές και ταυτότητες, ενεργά παράγωγα, προσωρινή γενιά και περιθώριο. Το measured είναι η ανεξάρτητη μέτρηση με περιθώριο. Η πρόβα ολοκληρώνει δύο αυτόματα rebuild και rollback σε δόσεις, ελέγχει τις 60 νέες συνθετικές ακροάσεις και κλείνει το cluster πριν από την ιδιωτική αξιολόγηση. Αν κάποιο βήμα σταματήσει ή λείπουν αποτελέσματα, μην προχωρήσεις.

- **stop, blocked, αποτυχία ή άγνωστο αποτέλεσμα** σημαίνουν ότι παραμένει κλειστή η εισαγωγή. Αυτό ισχύει και αν το generic εκτιμά 418 MiB και η τοπική μέτρηση είναι χαμηλότερη.
- **warn** χρειάζεται ανεξάρτητη εξέταση της μέτρησης και του διαθέσιμου χώρου. Το approval παραμένει false σε κάθε περίπτωση.
- Μην χρησιμοποιήσεις τμηματικές εισαγωγές για να παρακάμψεις τον έλεγχο. Μην αλλάξεις thresholds ή matcher και μην επιλέξεις replace.

Σύγκρινε το restored με τα afterImport, projection_complete, beforeScratchDrop, settled και undo. Τα heap και indexes είναι bytes ανά κατηγορία. Η διαφορά textBytes και distinctTextBytes είναι μόνο επανάληψη κειμένου και δεν αποτελεί αποδεδειγμένη εξοικονόμηση. Το spill είναι η μεγαλύτερη αύξηση προσωρινών αρχείων σε ένα βήμα. Το totalSpill αθροίζει όλα τα βήματα. Ούτε η συμπίεση ούτε το επιτυχημένο rollback ακυρώνουν ένα stop του generic. Κράτησε αμετάβλητο το περιθώριο αύξησης όταν συγκρίνεις δοκιμές.

## Βαθμονόμηση στο τερματικό

Η ένδειξη videoContainer προκύπτει από τον τύπο αρχείου μόνο για τη δειγματοληψία. Έλεγξε ότι το παράδειγμα είναι πραγματικά music video. Η ταξινόμηση και τα κλειδιά εξαρτώνται από τα metadata. Το time είναι εκτίμηση έναρξης για το Spotify, χρόνος scrobble για το Last.fm και έναρξη συσκευής για το Companion. Το end δείχνει την καταγεγραμμένη λήξη όπου υπάρχει. Το ms είναι ο μετρημένος χρόνος. Οι διαφορές deltaStartMs και deltaEndMs μετρούν τη χρονική απόσταση από την εκτιμώμενη έναρξη και την καταγεγραμμένη λήξη του Spotify σε χιλιοστά δευτερολέπτου. Έλεγξε ειδικά τις περιπτώσεις endOnly και competingAnchors. Η λήξη μιας ακρόασης μπορεί να είναι η έναρξη της επόμενης.

Σύγκρινε τις πρώτες δύο γραμμές ή τις τρεις όταν ζητηθεί. Οι επόμενες δείχνουν κοντινές επαναλήψεις. Δώσε y για την ίδια ακρόαση, n για διαφορετικές και ? αν υπάρχουν αμφιβολίες. Για τριάδα δώσε y μόνο αν συμφωνούν και οι τρεις. Έλεγξε έκδοση κομματιού, παύσεις, αλλαγή θέσης, offline, επαναλήψεις και διάρκεια. Μην υποθέτεις ότι η ώρα λήξης είναι ώρα έναρξης.

Εμφανίζονται έως 8 τυχαίες επιλογές για καθεμία από 12 κατηγορίες, το πολύ 96 συνολικά. Ξεκίνησε από το unique που μετρά κάθε υπό εξέταση περίπτωση μία φορά. Το overlappingCases μετρά όσες ανήκουν σε περισσότερες κατηγορίες και το memberships όλες τις συμμετοχές. Επομένως μια κατηγορία μπορεί να περιλαμβάνει επιπλέον παραδείγματα που επιλέχθηκαν από άλλη κατηγορία. Δες χωριστά falseMerge, missed και uncertain. Οι κρίσεις αυτές είναι προκαταρκτικές. Οι κατηγορίες μπορεί να επικαλύπτονται. Μην αθροίζεις τα αποτελέσματά τους. Ελλιπής κάλυψη, λανθασμένη ενοποίηση, επαναλαμβανόμενη διπλομέτρηση ή αβεβαιότητα απαιτούν εξέταση πριν από την ενεργοποίηση. Η αξιολόγηση δεν αποθηκεύει αποφάσεις ούτε αλλάζει το όριο των 2 δευτερολέπτων. Επανάλαβε με νέο δείγμα μετά από κάθε αλλαγή. Περισσότερες λεπτομέρειες στο [τεχνικό πρωτόκολλο](DEEP_LISTENING.md).

**Τέλος πρόβας.** Το merge, η εγκατάσταση και η πραγματική εισαγωγή είναι ξεχωριστές αποφάσεις. Αυτό το script δεν εκτελεί καμία από αυτές.

## 3. Απόφαση πριν από το deployment

Χρησιμοποίησε το τελικό generic μετά το rollback, μαζί με το measured. Το preliminary και το αρχικό offline dry run δεν περιέχουν όλες τις μετρήσεις. Απαιτούνται πηγή και προσωρινός server 17, comparable=true, blocked=false, επιτυχές rollback, αμετάβλητες προηγούμενες αποφάσεις, σωστή μεταχείριση των νέων ακροάσεων και ανασκόπηση του δείγματος. Σύγκρινε με τις ρυθμίσεις της φιλοξενούμενης βάσης, τον διαθέσιμο χώρο και τα χρονικά όρια. Σε προειδοποίηση έλεγξε και τεκμηρίωσε ιδιωτικά το περιθώριο πριν συνεχίσεις. Σταμάτησε αν το φορτίο άλλων εργασιών ή τα προσωρινά αρχεία καθιστούν ανεπαρκές το περιθώριο. Το approval παραμένει false. Η έγκριση deployment και η έγκριση εισαγωγής δίνονται χωριστά.

Το τοπικό αρχείο vault.ldebak.pg17.json δημιουργείται μόνο μετά την επιτυχή συγκρίσιμη πρόβα και τον καθαρισμό του cluster. Διατήρησέ το με δικαιώματα 600 δίπλα στο ίδιο κρυπτογραφημένο backup. Δεσμεύεται στο manifest του backup, στον κάτοχο, στο export, στις ρυθμίσεις και στις εισόδους του matcher. Η αλλαγή αρχείων, η αλλαγή ιστορικού ή η λήξη του backup απαιτεί νέο έλεγχο. Μην κοινοποιήσεις το αρχείο. Η ανασκόπηση του δείγματος και η απόφαση παραμένουν ευθύνη του κατόχου.

## 4. Μόνο μετά από έγκριση deployment

1. Έλεγξε στο σωστό project την έκδοση 17, το ενεργό m1-reviewed, το υπάρχον schedule και την απουσία εκκρεμών batches με τα read-only scripts `supabase/ops/lde-auto-status.sql` και `supabase/ops/capacity-check.sql` και τον παρακάτω έλεγχο. Η καταχώριση 20261215090000 ανήκει στο Ambient. Αν διαφέρουν οι ορισμοί ή έχει ήδη εφαρμοστεί παλαιό Deep SQL, σταμάτησε για συμφωνία του ιστορικού migrations.

```sql
select current_setting('server_version_num')::integer / 10000 as major,
       position('ambient_android' in pg_get_functiondef('public.lde_device_upload(uuid,text,jsonb)'::regprocedure)) > 0 as ambient,
       to_regprocedure('lde._deep_enabled(uuid)') is not null as deep_present;
select version,name from supabase_migrations.schema_migrations
where version in ('20261215090000','20261215090001');
select status,count(*) from lde.import_batches where status in ('staging','rolling_back') group by status;
```

2. Με επιβεβαιωμένο Ambient και deep_present=false εφάρμοσε μόνο το `supabase/migrations/20261215090001_lde_deep_listening.sql` στη δική του συναλλαγή από το εγκεκριμένο checkout. Χρησιμοποίησε τον υπάρχοντα μηχανισμό migrations του project και επαλήθευσε την καταχώριση 20261215090001. Μην επανεκτελέσεις το Ambient και μην εφαρμόσεις άλλα pending migrations. Αν λείπει το Ambient, σταμάτησε μέχρι να επιβεβαιωθεί χωριστά η εφαρμογή του.
3. Όταν το automatic processing είναι ενεργό, idle και χωρίς σφάλματα, εκτέλεσε ως διαχειριστής την ακόλουθη εντολή μόνο για τον συγκεκριμένο κάτοχο. Βάλε το UUID ιδιωτικά στη θέση του placeholder. Μην ενεργοποιήσεις ξανά ή αλλάξεις τη ρύθμιση του matcher.

```sql
select lde._deep_configure('<owner-uuid>'::uuid,true,'CHANGE DEEP LISTENING');
```

4. Περίμενε το υπάρχον scheduler να ολοκληρώσει build, προβολές, atomic swap και cleanup. Επιβεβαίωσε ξανά idle, χωρίς halt, και ότι ο κάτοχος βλέπει το σωστό ιστορικό. Κράτησε το αρχικό backup. Αν το baseline άλλαξε, επανάλαβε το βήμα 2 με νέο επαληθευμένο backup, πριν ξεκινήσει το Spotify staging.

## 5. Μόνο μετά από χωριστή έγκριση εισαγωγής

Στο ίδιο ιδιωτικό Bash όρισε την ακόλουθη συνάρτηση. Κάθε εκτέλεση διαβάζει στοιχεία χωρίς echo και τα κρατά μόνο στο subshell. Χρησιμοποίησε το session του κατόχου, publishable ή anon key και το project URL χωρίς path. Μη χρησιμοποιήσεις service role. Το backup πρέπει να παραμένει έγκυρο και πρόσφατο σε κάθε κλήση.

```bash
run_private_spotify_batch() (
  set -eu
  set +x
  umask 077
  vault="$HOME/deep-listening-rehearsal"
  export PG_BIN="$PREFIX/bin" TMPDIR="$PREFIX/tmp"
  unset LDE_DATABASE_URL
  for key in LDE_SUPABASE_URL LDE_SUPABASE_API_KEY LDE_ACCESS_TOKEN LDE_BACKUP_PASSPHRASE; do
    read -rs -p "$key > " "$key"
    printf '\n'
    export "$key"
  done
  node scripts/lde/spotify-import.mjs "$vault/export" --backup "$vault/vault.ldebak" --reviewed "$@"
)
run_private_spotify_batch --upload --accept-warnings
```

Επανάλαβε μόνο την τελευταία εντολή όσο η κατάσταση είναι staging. Κάθε κλήση στέλνει έως 25 chunks. Κράτησε ιδιωτικά το batch ID. Σε σφάλμα σταμάτησε και έλεγξε το αίτιο. Μην παρακάμψεις τους ελέγχους με απευθείας RPC. Σε committed σταμάτησε την αποστολή. Μετά το αυτόματο swap και cleanup επιβεβαίωσε σύνολα, χρόνους, αποτελέσματα αντιστοίχισης και διαθέσιμο χώρο. Έλεγξε και τον επόμενο κύκλο με τις νέες ακροάσεις. Μην ξεκινήσεις replace rebuild.

## 6. Αναίρεση αν χρειαστεί

Για την τελευταία παρτίδα Spotify με τα ίδια αρχεία, έγκυρο backup και επιβεβαιωμένο batch ID εκτέλεσε σε ιδιωτικό Bash την παρακάτω εντολή αντί για upload.

```bash
read -r -p 'Spotify batch ID > ' batch
run_private_spotify_batch --rollback "$batch"
```

Επανάλαβε την τελευταία γραμμή έως done=true. Κάθε κλήση αφαιρεί έως 20.000 εγγραφές της συγκεκριμένης παρτίδας. Η αναίρεση δεν απαιτεί το αρχείο PG17. Αν έληξε το backup κατά το staging, κράτησε το αρχικό αντίγραφο, πάρε νέο επαληθευμένο backup για την αναίρεση και χρησιμοποίησε τη διαδρομή του στη συνάρτηση. Μην επιχειρήσεις πρόβα πάνω σε μισή παρτίδα. Για committed παρτίδα περίμενε το αυτόματο rebuild και σύγκρινε το αρχικό ιστορικό μαζί με τις μεταγενέστερες ακροάσεις. Αν χρειάζεται απενεργοποίηση, μόνο μετά το cleanup εκτέλεσε την ίδια `lde._deep_configure` με false και περίμενε νέο ελεγμένο swap. Μην αφαιρέσεις τα packed tables, μην επαναφέρεις παλιούς readers πάνω σε packed build και μην αντικαταστήσεις την παραγωγή με παλιό dump.
