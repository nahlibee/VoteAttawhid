# Architecture

VoteAttawhid is a single Node.js process with no dependencies. It keeps the election in memory, saves it to one JSON file after every change, and serves three browser pages.

```
Browser pages (public/)
   │  JSON over HTTP(S), login token in the x-token header
   ▼
lib/http.js      security headers, request checks, static files, HTTPS + redirect
   ▼
lib/api.js       route table: who may call what, one transaction per change
   ├── lib/auth.js      codes, login sessions, limits on wrong codes
   ├── lib/election.js  the election's rules applied to the data
   │      └── lib/results.js  the counting rules (pure functions)
   └── lib/audit.js     hash-chained history, seals of closed rounds
   ▼
lib/store.js     load, upgrade old data, all-or-nothing durable saves, backups
   ▼
data/vote.json   (+ backups, + optional second copy on a USB key)
```

`server.js` only wires these together and starts listening. `lib/config.js` holds every environment setting.

## Rules that keep the count correct

**Every change is a transaction.** `store.transaction(fn)` runs a change synchronously. If it throws, the data returns to its last saved state; if it succeeds, the data is written to disk before the answer is sent. A browser that receives "saved" can rely on it. Handlers that need slow work (hashing a code) do it first, then open the transaction, because nothing else can run inside one.

**A paper has an identity.** The team page gives each paper a random `clientId`. If the answer is lost and the paper is sent again, the server returns the paper it already has. Ids are kept after a paper is deleted, so a late retry cannot bring it back.

**A decided result changes only in the open.** Papers of a closed round cannot be deleted without reopening it, which is recorded and hides any published result. A member decision that alters a closed round's outcome is allowed, because a pending name may be settled after closing, but it is recorded and shown to the supervisor.

**The saved file can be checked.** Each history line includes a hash of the line before it. Closing a round stores a seal of its papers. `GET /api/audit` recomputes both.

## Saving

`writeDurable` writes a temporary file, flushes it to disk, renames it over `vote.json`, then flushes the folder. A crash leaves the previous version or the new one. If `vote.json` cannot be parsed, the app refuses to start and leaves the file untouched.

Upgrades live in `migrate()` in `lib/store.js`. Each step checks the data itself and does nothing if already applied, so it is safe to run on every start.

## Adding to the app

- **A new API action:** add a line to the `routes` table in `lib/api.js` with its access level. It runs in a transaction automatically.
- **A new election rule:** put it in `lib/election.js` or `lib/results.js`, not in a route.
- **A new page script:** add a `.js` file in `public/`. The security policy blocks inline scripts and inline event attributes.
- **Name matching:** `norm()` exists in both `lib/results.js` and `public/common.js`. Test X29 fails if they differ.

## Tests

| Command | Covers |
|---|---|
| `node --test` | Counting rules, screen logic, API, security regressions, and 2,500 random API calls with an independent recount |
| `node e2e/ui-check.js` | Every button in a real headless Firefox |

`FUZZ_SEED=123 FUZZ_STEPS=20000 node --test test/fuzz.test.js` runs a longer random test. A failure prints the seed and step needed to replay it.
