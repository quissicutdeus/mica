# In-game commands

The console and chat commands micaOS registers, what each one does, and which of
them can change something you cannot get back. `AGENTS.md` §1 carries the
one-line version; this is the reference behind it.

Every command is registered with `RegisterCommand(..., false)` — the `false` is
FiveM's own restriction flag, and it is deliberately not the gate here. micaOS
checks the ace list itself, in the command's handler, so that a refusal can say
something rather than being swallowed by the client.

## Who may run them

**All of them but `micaimport`, `micacrypt` and `micahttp` are admin-gated by
`isAdmin` in `server/services/Admin.ts`**; those three take the server console
and nobody else. That reads the `mica_admin_aces` convar, which defaults to
`mica.admin` and `command`:

```cfg
setr mica_admin_aces "mica.admin,mygroup.staff"
```

`command` is in the default list on purpose. `add_ace group.admin command allow`
is the near-universal setup, and anyone holding it can already do anything the
phone's Developer Tools offer by console — so recognising it grants nothing new,
while requiring a second micaOS-specific ace made the resource read as broken to
a server owner who was already a full admin. `mica.admin` stays for granting
phone admin to somebody who is _not_ a server admin, which is the case a
dedicated ace exists for. Ace objects are hierarchical, so allowing `mica`
already covers `mica.admin`.

The convar is read per check, not cached, so adjusting permissions takes effect
without restarting the resource. An empty or whitespace-only value falls back to
the defaults rather than locking everyone out silently.

**The server console (`source` 0) is trusted by definition** — it has no
principals to check.

## The commands

| Command                                 | Does                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| `micaschema`                            | Reports where the database differs from the code. Changes nothing                       |
| `micaschema apply`                      | **Console only.** Runs pending migrations, then creates missing tables and adds columns |
| `micaschema status`                     | Prints what the last `apply` since start came to, for a script that sent it over RCON   |
| `micamedia`                             | Reports `mica_media`'s size and its top ten holders. Changes nothing                    |
| `micamedia prune`                       | **Console only.** Expires old media and erases orphaned media now; deletes nothing      |
| `micastorage`                           | Reports every `mica_` table's size and rows by status, largest first. Changes nothing   |
| `micacharge [playerId] <0-100>`         | Sets a player's battery level; omit the id for yourself                                 |
| `micaseed` / `micaseed add`             | Creates test characters, contacts and threads for the caller                            |
| `micaseed text <firstname> <message>`   | Has a seeded character text you — exercises inbound delivery                            |
| `micaseed clear`                        | Erases everything `micaseed` created (hidden, kept); leaves its `players` rows          |
| `micacall [number \| firstname]`        | Rings yourself — a real call, peer faked. See `docs/testing-voip.md`                    |
| `micacall end`                          | Force-ends your own active call                                                         |
| `micaimport <qb-phone\|lb-phone\|npwd>` | **Console only.** Reports what it would bring across from that phone. Changes nothing   |
| `micaimport <source> --apply`           | **Console only.** Brings it across. A second run brings nothing new                     |
| `micacrypt status`                      | **Console only.** Counts sealed, plaintext and unreadable bodies. Changes nothing       |
| `micacrypt backfill`                    | **Console only.** Reports what `--apply` would seal. Changes nothing                    |
| `micacrypt backfill --apply`            | **Console only.** Seals plaintext bodies and re-seals old keys'. Safe to repeat         |
| `micacrypt keygen [kid]`                | **Console only.** Prints the steps that set a content key up. Writes nothing            |
| `micahttp webhook`                      | **Console only.** Posts one labelled test embed to the audit webhook; prints the answer |
| `micahttp catalog`                      | **Console only.** Fetches the add-on catalog now, past its cache; prints what came back |

Source: `server/services/Schema.ts`, `Media.ts`, `Storage.ts`, `Battery.ts`,
`Seed.ts`, `Phone.ts`, `Import.ts`, `ContentKeys.ts` and `OutboundHttp.ts`
respectively — one `RegisterCommand` each.

## The two that are gated harder than the rest

**`micaschema apply` and `micamedia prune` take the server console and nobody
else**, `isAdmin` notwithstanding. They are the two commands in the resource
that restructure or hide data in bulk: one changes a live schema, the other
moves rows to `expired` and `erased`. Nothing is deleted (MICA-428), so a hidden
row can still be recovered from the database, but no player can bring it back.
Both check `isAdmin` _first_, so an ordinary player is refused for the same
reason they would be refused the report, rather than being told a privileged
subcommand exists.

Each one has a dry run, and it is the bare command. `micaschema` reports the
drift the migrator will and will not touch; `micamedia` reports the table's size
and its heaviest holders. **Read the bare form before running either
subcommand** — `micamedia` in particular is what an owner should read before
setting `mica_media_retention`, since a retention window nobody measured against
the real table is how a sweep hides more than anyone expected. If
`mica_media_retention` is unset, `prune` says so and still runs the orphan
sweep.

**`micastorage` is the report to read when planning storage.** Since nothing is
deleted any more (MICA-428, MICA-429), the database only grows: retention,
erasure and a player's own delete move a status, and the row stays. It lists
every `mica_` table, largest first, with its data and index size and its rows by
status, `active` kept apart from every other status. A table with no status (the
audit log, the migrations ledger) gets a plain count. Read "inactive" as "not
`active`", not as "hidden": it includes statuses players still see, such as
`paid`, `sold` and `archived`. It changes nothing, so there is no subcommand and
no dry run, and it is admin-gated like `micamedia`. The breakdown prints to the
server console; an in-game admin gets a one-line toast. A second run while one
is reading is refused. Sizes are InnoDB's statistics and lag a table that just
grew; the row counts are exact. It prints table names, statuses, counts and
sizes, never a player.

## `micaimport` takes the console for its dry run too

`micaimport` (MICA-233) reads another phone's tables — qb-phone's, lb-phone's or
NPWD's, in the same database — and brings contacts, threads, gallery images and
posts across. Unlike the two above, even the bare form is console-only: its
report names every table and counts every player's rows, which is more of the
database than an in-game admin needs to see, and there is no in-game reason to
run it. Anyone else is refused with the same message as `micaschema apply`.

The bare command is the dry run and writes nothing, not even a phone for a
player who has none yet. `--apply` writes, and records each source row it
brought across in `mica_import_ledger`, so a second `--apply` reports zero new
rows and an interrupted run can simply be repeated. The source tables are only
read. Every row it does not bring across is counted under a reason — an owner it
cannot match to a character, an attachment, a post over 280 characters, a
duplicate — so the report adds up to what the source held. A text message longer
than 12,276 characters is cut to that length, never through the middle of an
emoji, and with a content key set every imported message is sealed on the way
in. With a key set, a qb-phone message's ledger entry is an HMAC rather than its
text (MICA-340): a re-run keys any older entry it matches, and `--apply` refuses
to run, writing nothing, while any entry is keyed under a content key the key
file no longer holds, since it could not recognise those messages and would
import them twice. Source: `server/lib/import/`.

## `micacrypt` is console only, all of it

`micacrypt` (MICA-165) manages the key that seals message, DM and mail bodies at
rest; [`docs/security.md`](security.md) has what that does and does not protect.
Every subcommand refuses any `source` but the console, `status` included: its
counts describe every player's content, and `backfill --apply` rewrites it. Only
one `status` or `backfill` runs at a time.

- **`keygen [kid]`** writes nothing and prints no key (MICA-303). FXServer lets
  micaOS write nowhere a key belongs, and this console is logged, so it prints
  the steps instead: make a resource of its own, `mica-keys`, with a two-line
  `fxmanifest.lua` (`fx_version 'cerulean'`, `game 'common'`); write the key
  there from a shell with
  `(umask 077; set -C; printf '%s %s\n' "<kid>" "$(openssl rand -base64 32)" > ".../mica-keys/mica-content.key")`,
  which refuses to overwrite a file, or better, write it outside `server-data`
  and symlink it there; add the `set mica_content_key_file` line it prints; then
  restart and run `backfill --apply`. The key id defaults to `k`, the UTC date
  and the time (`k20260929-1824`), and an id the running keyring already holds
  is refused, since a key file with one id twice is refused whole. A path is
  refused: "keygen takes no path". Use `set`, never `setr`, which would send the
  path to every client.
- **Back up the key file** (a step of keygen's list, not an afterthought). Since
  MICA-428 nothing is deleted: erased, expired and taken-down rows are kept as
  evidence, and most of them are sealed under this key. Lose the file and every
  one of them, every blind index and every sealed version is unreadable for
  good. Copy the **whole file, every line**, to somewhere that is not
  `server-data`, not the repo, and not the same place as your database backup: a
  database backup without its key file cannot be read, and a key stored beside
  the dump defends nothing. Do it before running `backfill --apply` the first
  time, and again each time the file changes.
- **`status`** and **`backfill`** cover every sealed column, a phone's own
  content included (MICA-431): notes, contacts, the call log, saved places,
  photos, notifications, a report's note and a Dark Chat export's alias, as well
  as the conversation bodies. A phone's rows are read under the phone they are
  bound to, so a row that has changed hands still counts and seals correctly.
- **`status`** counts, per sealed column, the rows under the active key, under
  each older key, still plaintext, sealed but unreadable, and plaintext too long
  to seal (a note, say, longer than about 12,276 characters, which `backfill`
  reports and leaves as it is), plus persisted DM notifications that still carry
  message text. For a blind index (MICA-432) it counts the index rows not on the
  active key, per index; remove an old key line only when that is zero.
- **`backfill`** is the dry run of the same walk. **`backfill --apply`** seals
  every plaintext body, re-seals every body under an older key, and blanks the
  old DM notifications, before it seals, so a preview is never kept sealed. It
  walks each table by id, `--batch N` rows at a time (default 500, at most
  5000), one compare-and-set `UPDATE` per row, so no statement locks or rewrites
  a table, and a body a player edits mid-run is left for the next run rather
  than overwritten. After sealing it re-indexes each blind index to the active
  key, and reports an index it left as a duplicate (two contacts with the same
  number, written in the window between enabling or rotating a key and this run)
  and one it could not make because the value would not open. `updated_at` is
  pinned, so nothing reads as edited. A second run changes nothing. It refuses
  to start without a usable key. After the bodies it walks the import ledger the
  same way and keys each qb-phone message entry still holding its body verbatim
  with an HMAC under the active key (MICA-340). An entry stored as a SHA-1, or
  keyed under an older key, cannot be re-keyed from the ledger alone and is
  counted instead; a `micaimport qb-phone --apply` re-run keys those it still
  has the source row for. `status` and `backfill` warn that entries under an
  older key match a re-import only while that key stays in the key file.

**Rotating the key** starts from the same steps, and the backup is one of them:
copy the new file, old lines included, before you restart. An old line removed
from the live file is gone for any row still under it, so keep the last backup
that holds it until `status` shows nothing left there. Write the new key's line
with step 2 into a scratch file, put it **first** in the live key file with the
old lines after it, restart the resource, run `backfill --apply`, and remove an
old line only once `status` shows nothing left under it. A body under a key that
is no longer in the file reads as 🔒. Import ledger entries keyed under the old
key stay under it unless a `micaimport` re-run re-keys them; once that key is
gone, `micaimport --apply` refuses to run until it is back.

## `micahttp` reaches out on demand, from the console only

`micahttp` (MICA-322) sends one request through either of micaOS's two outbound
callers that otherwise only a player's action reaches: the Discord audit webhook
and the add-on catalog relay. An owner can see either one work without
moderating anything or opening the Store. Like `micaimport`, it refuses any
`source` but the console: both subcommands make the server contact a third party
on demand.

- **`webhook`** posts one embed titled "micaOS webhook test", carrying the line
  "micaOS webhook test: not a moderation event.", through the same request and
  rate limit as real audit posts, and prints the status the host answered or why
  there was none. A redirect is refused, so the embed never reaches a host the
  convar did not name. It prints the URL's scheme and host only, never its path:
  a Discord webhook URL's path is its token. With the webhook convar unset, or
  not `https://`, it says so and sends nothing.
- **`catalog`** fetches the catalog through the checks the Store applies —
  `https://` only, the host in `mica_addon_hosts`, no redirects, at most 1 MiB,
  a JSON array — past the ten-minute cache, and prints the entry count and up to
  ten ids. Success refills the copy every phone gets; a failure prints its
  reason and holds phones at "unavailable" for a minute, as a phone's own failed
  fetch would. Userinfo, query and fragment are stripped from the printed URL.

## `micacall` runs in game, not from the console

It refuses `source` 0 with "Run this in game as the player you want to ring."
The command rings _you_, so there has to be a you. With no argument it uses
`5550100`; with a seeded character's first name it rings from that character's
number, mirroring `micaseed text <firstname>`. If your own phone is not in hand
or has been disabled with `SetPhoneEnabled`, nothing rings and the command says
so (MICA-474). [`docs/testing-voip.md`](testing-voip.md) maps how far this gets
you without a second connected player, and where it honestly stops.

## Why `micaseed` writes real `players` rows

A fresh database has one character and nobody to text, and a conversation needs
a real counterpart: `conversations:create` resolves a phone number to a
`citizenid` and gives up when it cannot, and
`mica_messages_participants.citizenid` is a foreign key onto `players`. A
made-up string will not do.

So the seeded rows are genuine `players` rows. They are marked twice — by a
license nothing else in the database uses (`SEED_LICENSE`, `server/lib/seed.ts`)
and by a `citizenid` prefix — which is what lets `micaseed clear` find exactly
its own rows and nothing a person made. It erases them (`status = 'erased'`,
hidden and kept) and leaves the `players` rows in place: that table is the
framework's, with no status to move, and the next `micaseed` reads them to skip
creating the characters again. Nothing seeds automatically; the command is the
only way in.

`micaseed clear` needs no loaded character, because it is scoped by the license
rather than by the caller. Every other form does: run it in game, as the
character you want the data to belong to.
