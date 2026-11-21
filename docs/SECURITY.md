# Security

This page is for whoever runs the app at the general assembly. It says what the app protects against, what it cannot protect against, and what to do on the day.

## Checklist for the day

**Before the event**

1. Run `./make-cert.sh` **on the venue's network**, then start the app. The start warns if the certificate does not cover the laptop's address.
2. Choose a supervisor code of at least 6 characters that nobody can guess. A longer one is better.
3. Use a private Wi-Fi router with a WPA2 or WPA3 password. Only counting devices should join it.
4. Plug in a USB key and start with a second copy of the data:
   ```bash
   BACKUP_DIR=/run/media/$USER/KEY ./start.sh
   ```
   The rounds tab shows whether the second copy is working.
5. Have every team log in before the first round. A code already in use cannot be opened elsewhere.

**During the count**

- Hand team codes over in person.
- If a code may have leaked, or a device fails, press «رمز جديد».
- A red bar on a team's screen means the server cannot be reached. Papers are not confirmed until it disappears. Pressing save again is safe: a paper is never counted twice.

**After each result**

- Print the results. The printout carries the fingerprints of the history and of each round's papers, which is what proves later that nothing changed.

**After the event**

- Copy `data/` to a safe place, then delete it from the laptop. It contains members' names.
- Remove the imported certificate authority (`certs/ca.pem`) from the devices that trusted it.

## What the app protects against

| Threat | Protection |
|---|---|
| Crashing the server with a crafted request | Requests are validated; one failure cannot stop the others |
| Tying up the server with very slow requests | Every request has a time limit, however slowly it arrives |
| A paper counted twice after a network failure | Each paper has an identity; a retry returns the saved paper |
| Guessing codes | Limits per device, a shared limit for team codes across all devices, slow hashing |
| Someone on the network claiming the first setup | Setup only from the laptop itself, or with a key shown in its terminal |
| A malicious website acting through a logged-in browser | Foreign origins and non-JSON requests are refused |
| Script injection through a name | Names are always displayed as text, and a strict Content-Security-Policy applies |
| A name disguised with invisible characters | Removed on entry and ignored when comparing names |
| Stolen data file revealing logins | Only fingerprints of login tokens are saved; the file is private to the user |
| Power cut or crash during a save | Atomic, flushed writes |
| Partial results on the public screen | Only closed rounds can be published; reopening hides the result |
| Silent edit of the saved file | Hash-chained history and sealed papers; the history tab reports any mismatch |

## What it cannot protect against

- **Someone with full control of the laptop.** They could rewrite the data and recompute every fingerprint. Only a **printed** fingerprint, made before the change, exposes this. Keep the laptop attended.
- **A wrong entry by a team.** The app cannot read paper ballots, so the paper count is compared with the present count, and physical papers must stay available for a recount.
- **The same paper entered twice by hand.** Papers are not numbered. Move entered papers to a separate box.
- **A stolen supervisor session on an unlocked device.** Log out when leaving the table. Changing the supervisor code requires the current code and ends other supervisor logins.
- **Login tokens in browser storage.** The security policy makes theft through script injection very hard, but anyone using the device itself can reach them. Logins expire after 24 hours.

## Running it online

The app is designed for a closed room. If it must run online, put it behind an HTTPS reverse proxy and set:

| Variable | Purpose |
|---|---|
| `ALLOWED_ORIGINS` | The public address, for example `https://vote.example.org` |
| `TRUST_PROXY=1` | Read the device address from the proxy, so wrong-code limits apply per device. Set it only behind a proxy that overwrites `X-Forwarded-For` |
| `SESSION_TTL_HOURS` | How long a login lasts (default 24) |
