# VoteAttawhid

Web app for counting the paper votes of two kinds of general assembly. The interface is in Arabic.

- **انتخاب المكتب الجهوي** (regional bureau): election of the president and of the five members of the regional bureau.
- **انتخاب مكتب الفرع** (branch bureau): election of the branch head and of the four members of the branch bureau.

## Start it

The app runs on one laptop, the **server**. The other laptops only need a browser: they open the app by its address over the Wi-Fi, without internet.

### 1. Install, once, on the server laptop

**Windows**

1. Install Node.js: on [nodejs.org](https://nodejs.org), download the **LTS** version, run the installer and keep the default choices.
2. Get the app: on [github.com/nahlibee/VoteAttawhid](https://github.com/nahlibee/VoteAttawhid), press **Code**, then **Download ZIP**. Right-click the downloaded file, choose **Extract All**, and put the folder somewhere easy to find, such as the Desktop. Do not run the app from inside the ZIP.

**Linux**

1. Install Node.js 18 or newer with the system's package manager, for example `sudo pacman -S nodejs` (Arch) or `sudo apt install nodejs` (Ubuntu 24.04 and later). Check with `node --version`. If it shows a version below 18, install from [nodejs.org](https://nodejs.org) instead.
2. Get the app:

   ```bash
   git clone https://github.com/nahlibee/VoteAttawhid.git
   cd VoteAttawhid
   ```

Nothing else to install: the app has no other dependencies. To update it later, run `git pull` in the folder (Linux), or download the ZIP again and copy your `data` folder into the new one (Windows).

### 2. Start the app

- **Windows:** double-click `start.cmd` in the app folder. If Windows says the file comes from the internet, choose **Run**. Windows then asks permission to change the firewall: choose **Yes**. If it later asks whether to allow Node.js on the network, choose **Allow**.
- **Linux:** in the app folder, run `./start.sh`. It may ask for your password to open the firewall port.

Both scripts open the app's port (3000) to the local network while it runs, keep the laptop awake even with the lid closed, and undo both when the app stops. `node server.js` also starts the app, but without these.

The window then shows the addresses:

```
Vote counting app is running.
  This computer:  http://localhost:3000
  Other computers: http://192.168.1.20:3000
```

Keep this window open during the whole vote: closing it stops the app.

### 3. Choose the supervisor code, right away

On the server laptop, open `http://localhost:3000/admin` and choose the supervisor code (at least 6 characters). Do this before anyone else connects: the first person to open `/admin` chooses the code.

### 4. Connect the other laptops

1. Connect every laptop, the server included, to the same Wi-Fi router.
2. Start the app on the server laptop (step 2) **after** it is connected to the router, so the address shown is the router's one.
3. On each team laptop, open the browser and type the "Other computers" address followed by `/team`, for example `http://192.168.1.20:3000/team`. Each team then logs in with its 5-digit code.
4. On the laptop connected to the projector, open the same address without `/team`, for example `http://192.168.1.20:3000`.

The address can change from one day to the next: always read it in the server's window.

### Stop the app

Press `Ctrl+C` in the server's window (on Windows, answer `Y` if asked "Terminate batch job"). All data is already saved, so nothing is lost. Start it again the same way: the counts, teams and logins are still there.

### If a laptop cannot connect

- Check it is on the same Wi-Fi as the server, not on another network or mobile data.
- Check the address, including `:3000`, and that it starts with `http://` (or `https://` once HTTPS is set up).
- On the server laptop, open `http://localhost:3000`. If that fails too, the app is not running: look at its window.
- On Windows, if the start window said Node.js is blocked: Windows Security > Firewall & network protection > Allow an app through firewall > Change settings, tick Node.js for Private and Public, then restart the app.
- If you started with `node server.js` instead of the start script, the firewall may be closed: use the start script.

### The pages

Three pages:

| Page | Who | What |
|---|---|---|
| `/admin` | Supervisor | Choice of the election, then its member list, counts, rounds, cancelled papers, live detailed results |
| `/team` | Counting teams | Fast entry of voting papers |
| `/` | Everyone (projector) | Results the supervisor has published |

The supervisor creates the counting teams in `/admin`, and each team gets its own code.

### The two elections

After logging in, `/admin` asks which election to work on, and opens its page: `/admin?e=regional` or `/admin?e=branch`. «تغيير الانتخاب» at the top goes back to the choice. Each election has its own member list, teams and codes, expected and present counts, rounds, archive and history. The supervisor code is the same for both.

A team's code belongs to the election it was created in, so the team page needs no choice: the team simply logs in with its code. The public page `/` shows the published results of both elections, under the name of each.

All data is saved in `data/vote.json` after every action. A backup copy is made each time the server starts.

## On the day

0. On `/admin`, choose the election.
1. **Members** tab: paste the member list (one name per line, a column copied from Excel works).
2. **Teams** tab: create one team per counting table and hand each team its code.
3. **Settings** tab: enter the number of members expected and the number present.
4. **Rounds** tab: create a round, press "open", and the teams start entering papers. Close it when all papers are in (teams set doubtful papers aside for the supervisor), enter the number of cancelled papers, then publish.
5. Each round offers a button that prepares the next one from its results (candidates already filled in).

### Rounds of the regional election (انتخاب المكتب الجهوي)

| Round | Each paper | Winner rule |
|---|---|---|
| President: nomination | 3 to 5 names, free | The 5 members with the most votes |
| President: vote | 1 name among the candidates | Absolute majority |
| President: run-off | 1 name among the first two | Majority of those present |
| Bureau: vote | Up to 5 among the president's list | The first 5 who reach the absolute majority |
| Bureau: re-vote | Up to the seats left | Majority of those present |

### Rounds of the branch election (انتخاب مكتب الفرع)

| Round | Each paper | Winner rule |
|---|---|---|
| Branch head: nomination | 3 to 5 names, free | The 5 members with the most votes |
| Branch head: vote | 1 name among the candidates | Majority of those present |
| Branch head: run-off | 1 name among the first two | Relative majority: the most votes |
| Bureau: vote | Up to 4 among the 4 to 7 members proposed by the head | The first 4 who reach the majority of those present |
| Bureau: re-vote | Up to the seats left | Majority of those present |

The server refuses a branch bureau round with fewer than 4 or more than 7 candidates, or more than 4 names a paper. The expected count of a branch election starts empty: enter it in the **Settings** tab if a round uses the absolute majority.

### Rules for both elections

- Absolute majority = half of the members expected, rounded down, plus one (170 gives 86).
- Majority of those present = the same, from the number present. Cancelled papers do not lower it.
- The number present can be changed at any time (also from the rounds tab). It applies to rounds that are open or not opened yet; a round keeps the numbers it was closed with, so later changes never alter a decided result.
- A draw for the last place is shown with the names concerned; the supervisor decides what to do (usually a re-vote round between them).
- A name written twice (or more) on a paper, or a name that is not a candidate of the round, is removed from it entirely, as if it was never written. The paper then counts for the other names, unless too few remain, in which case the team sets it aside.
- Teams cannot cancel a paper. A paper with too few or too many names, unreadable or blank is set aside without being entered. The supervisor examines these papers, enters the number of cancelled ones on the round, and hands any valid one back to a team while the round is open.
- In the nomination round a team can add a name that is not on the list and carry on. The name waits for the supervisor, who gets a notice on the supervisor page and accepts it (its votes, including those already entered, count at once), rejects it (its votes never count), or merges it with an existing member. Until then its votes are not counted.
- Only the supervisor creates teams. Each team logs in with its own 5-digit code, which the supervisor hands over in person. A team can be added at any time, even during a round.
- Each team works on one device at a time: a second device using the same code is refused. Logging out frees the team.
- If a device fails or a code leaks, «رمز جديد» replaces the code and frees the team, so it can log in from another device. A team with no papers can be deleted.
- A rejected name is removed from its papers. A paper left with too few names counts as cancelled, unless the name is accepted later.
- Only one round can be open at a time, so a team cannot enter a paper in the wrong round.
- After 5 wrong team codes, a device must wait 1 minute before trying again.
- The **السجل** tab keeps the history of every change (papers deleted, cancelled counts, rounds, names, teams, logins) with its time and author. It cannot be edited from the app.
- **Members who cannot be voted for:** paste their names in the **لائحة الأعضاء** tab. They stay registered, and the expected count, the present count and both majorities do not change. A blocked name written on a paper is removed from it, as for a name that is not a candidate. Enter this list before the first round: a name already on a paper or a candidate list cannot be blocked, so that no entered vote changes.
- **Archive:** a round is never erased. «أرشفة» moves it, with its papers and results, to the **الأرشيف** tab. It is closed, taken off the public page and cannot be changed. «استرجاع» brings it back, unpublished.
- The approval of the two vice-presidents is counted on the podium and is not in the app.

### Entry shortcuts for the teams

- Nomination: type the first letters, `Enter` picks the name, `Enter` on the empty field saves the paper, `Backspace` removes the last name.
- Candidate rounds: press the candidate's number, then `Enter`. Press `0` for each name on the paper that is not a candidate (not counted).
- A paper entered by mistake: press «طلب حذف» in the list under the entry area. The supervisor gets a notice and accepts or rejects. The paper stays counted until accepted, and a rejected request cannot be sent again.

## Where to run it

- **In the room, without internet:** as described in [Start it](#start-it).
- **Online:** deploy on any Node.js host with a persistent disk; set `PORT` and `DATA_DIR` if the host requires it.

## Equipment for the event

- 1 laptop for the supervisor (also runs the app when used without internet), with its charger
- 5 laptops, one per counting team, with chargers; any recent browser
- 1 Wi-Fi router (no internet needed) and power strips
- 1 projector or large screen, plus a laptop or the supervisor's one to show the results page
- 1 printer for the final results (optional; the supervisor page prints directly)
- Blank voting papers, one per member per round (about 170 × 6 to cover re-votes), pens, and a box per team for papers already entered
- A tray for papers set aside, at the supervisor's table

To use another port than 3000, start with `PORT=8080 ./start.sh` (Linux), or run `set PORT=8080` in a command prompt and then `start.cmd` from the same prompt (Windows).

## HTTPS (optional)

The app works fully in plain HTTP. HTTPS encrypts the traffic on the Wi-Fi, so someone else connected to the router cannot read the codes typed.

On a Linux server laptop with `openssl` installed, after connecting to the event's router:

```bash
./make-cert.sh
```

This creates a certificate for the laptop's current addresses in `certs/`. Restart the app: it now answers in HTTPS and sends `http://` visitors to it. Run the script again, then restart, whenever the laptop joins another network or gets another address.

`make-cert.sh` does not run on Windows. For a Windows server laptop, run `./make-cert.sh IP:192.168.1.20` on a Linux computer, with the Windows laptop's address, and copy the resulting `certs` folder into the app folder on the Windows laptop.

Until the certificate is trusted, each browser shows a "not private" warning. To remove it, copy `certs/ca.pem` to each laptop (a USB key works) and import it once:

- **Firefox:** Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import, choose `ca.pem`, tick "Trust this CA to identify websites".
- **Chrome or Edge on Windows:** rename the file to `ca.crt`, double-click it, choose Install Certificate > Current User > "Place all certificates in the following store" > Browse > **Trusted Root Certification Authorities**, then finish.
- **Chrome on Linux:** Settings > Privacy and security > Security > Manage certificates > Authorities > Import, choose `ca.pem`, tick "Trust this certificate for identifying websites".

Never share `certs/ca-key.pem` or `certs/key.pem`: they stay on the server laptop.

## Tests

```bash
node --test
```

Browser test of every button and the election scenarios, in a headless Firefox with throwaway data (about 3 minutes):

```bash
node e2e/ui-check.js
```

The test plan, with the manual checklist for every button and the full election scenarios, is in [docs/TEST_PLAN.md](docs/TEST_PLAN.md).
