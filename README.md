# Evaporate

Keeps the airport ground in Microsoft Flight Simulator 2024 as wet as the real weather of the past days says it should be: damp, wet or puddled at your departure and destination, and drying naturally. It makes no rain, does not change the weather, and does not need the sim's Developer Mode.

## Read this before you use it

- **How it works, and the risk.** Evaporate changes three numbers in the running sim's memory (how wet the ground is, and how fast rain wets it and it dries), at places found by examining the sim's memory and program. Microsoft's Services Agreement, which the sim's terms include, does not allow reverse engineering its software, and says breaking its terms can lead to action against your Microsoft account. A post in the official forum's announcements also advises against tools that rewrite the sim's memory. **Use it at your own risk.**
- **Which sim it works with.** Microsoft Flight Simulator 2024 on PC, from **Steam** and from the **Microsoft Store or Xbox app**. It has worked on Steam versions 1.9.24.0, 1.9.36.0 and 1.9.37.0, and on Microsoft Store versions 1.9.24.0 and 1.9.37.0 (the current version in December 2026). MSFS 2020 has its own edition, a separate download. Evaporate does not run on an Xbox console. On Linux, a player runs it through Proton (GitHub issue #10); the author has not tried that. It finds where the wet ground is kept by looking through the sim's own code, and changes the ground only when exactly one place fits, checking the sim's code again before every change. A sim update can change the sim so much that it no longer finds the ground: then it changes nothing, and the tablet says so ("Sim not recognised", with your sim's version and store). If the ground ever looks wrong, set Evaporate to Off in the tablet's Options (the sim then has its own ground back) and tell the author.
- The author has flown with it on one PC (Steam) over several flights, the longest over ten hours. Players have sent reports from other PCs, Microsoft Store copies included. The Sim date option, added in version 1.1.0, has had less use than the rest.
- **Known limit:** aircraft whose effects come pre-built into their own files (some iniBuilds aircraft do) may keep spraying from the wet ground after the engines are shut down. The engine spray fix (see below) covers the others; only those aircraft's makers can change theirs.
- **Known limit:** after heavy rain, big puddles stay in the low spots of a real airport for days, long after the pavement itself has dried. The sim has one wetness number for the whole airport, so it cannot show dry pavement with a few big puddles: while big puddles stand, the whole ground looks damp, and no standing puddles show. How damp is a first guess (the tablet's Big puddles option changes it).

## What you need

- Windows 10 or 11 and Microsoft Flight Simulator 2024 on PC, from Steam or from the Microsoft Store or Xbox app (see above for the versions it has worked on).
- Nothing else to install: the download carries its own copy of [Node.js](https://nodejs.org) 24, in the `node` folder with its licence, and Evaporate runs on that. If you delete that folder, Evaporate uses a Node.js 24 or newer installed on your PC instead, and install.bat says what to do when there is none (after installing Node.js, restart the PC or sign out and back in so Windows can find it).

To see which version you have, open `logs\evaporate-run.log` after Evaporate has run once with the sim: it has a line "The sim is version ...". If your sim is not recognised, nothing is changed, and the tablet says so.

## Install

1. Unzip this folder somewhere it can stay (not inside the sim's folders).
2. Close the sim.
3. Double-click **install.bat**. It builds one small helper program, `groundctl.exe`, from the source in `helper\src` with the compiler built into Windows, adds the tablet app and the engine spray fix (see below) to the sim, and adds one entry to the sim's startup list (`exe.xml`, saved first as `exe.xml.before-evaporate`). The entry runs the Node.js from the `node` folder on `tools\launch.cjs`, a short text script that starts Evaporate in the background. It does this for every copy of the sim on your PC (the Steam copy and the Microsoft Store or Xbox copy), and its last lines say which copy it added Evaporate to. It asks for your SimBrief name or Pilot ID, which is optional (you can also enter it later in the tablet app).
4. Start the sim. Evaporate starts with it (a black window may flash for a moment as it starts, and closes by itself); the tablet in the cockpit has an Evaporate app that shows what the ground is set to and why, and has options (see below). Everything it does is also written to `logs/evaporate-run.log`.

**Trying the 2.0 beta alongside 1.2.4.** Unzip the beta into its own folder (for example `D:\Evaporate-beta`), close the sim, and run **install.bat**. Only one copy of Evaporate runs at a time: `install.bat` replaces the startup entry in `exe.xml` and updates the tablet app in Community. If you want to keep your saved options and SimBrief name, copy `settings.json` from your 1.2.4 folder into the beta folder before starting the sim. To switch back to 1.2.4 at any time, close the sim and run **install.bat** in your 1.2.4 folder.

**Updating from an older version.** Close the sim, unzip the new version over the old folder (your `settings.json` stays there) and run **install.bat** again: it builds the new helper program. Version 1.1.1 took out the starter program `evaporate-start.exe` that version 1.1.0 built. If Windows says a file is in use, restart the PC and try again.

## The tablet app

The Evaporate app on the cockpit tablet shows what the ground is set to and why, your flight plan, and the latest messages. Under **Options** you can choose:

| Option | Choices |
| --- | --- |
| Ground for | **Sim date** (the default since 2.1.1): the real weather recorded for the date and time your sim shows, so a sim set to an earlier day gets the ground of that day. It then follows your sim's clock, and "Dries by" is not used. If your sim's clock is ahead of the real time, the real time is used. **Real time** (the default before 2.1.1): the real weather of the real time, whatever date your sim shows. |
| Dries by | **Sim clock** (the default): the ground dries as time passes in your sim. **Real clock**: it dries by the real time and the real weather. Not used while Ground for is Sim date. |
| Drying speed | **Slower** (about half speed), **Normal** (the default), **Faster** (about double). Slower also leaves the ground wetter when you arrive, and faster drier. |
| Big puddles | How the whole ground looks while big puddles stand: **Off** (the ground dries as soon as the pavement does), **Damp** (the default), **Wet** (a first guess, and it looks quite wet). |
| Ground look | **Auto** (the default) follows the weather. **Dry**, **Damp**, **Wet** or **Soaked** hold the whole ground at that look, whatever the weather says, for a screenshot or a video. Overrides Real Snow while set by hand. |
| Real Snow | **On** (the default) or **Off**. On keeps the sim's snow showing while snow lies or falls, freezes standing water below freezing, and melts snow into the ground model as pavement warms. Off works like Evaporate 1.2.4, except snowfall no longer counts as rain. |
| Wet patches on snow | **Fewer**, **Normal** or **More** (the default). Adjusts how wet snowy ground looks while snow lies. **More** keeps light wet patches on frozen snowy pavement (like plowed, de-iced ramps). Note: "snow lying" comes from the weather data, so when the data says snow is lying but the sim draws none, **More** makes bare pavement look damp (**Normal** leaves it dry). |
| Evaporate | **On** (the default) or **Off**. Off gives the sim its own ground back. |
| Text size | **Small**, **Normal** (the default) or **Large**. Adjusts text scaling inside the tablet app; the layout also auto-fits when MSFS 2024's tablet is set to Small. |
| Report a problem | Saves a scrubbed bug file (with your Evaporate options, recent flight samples and a compact weather snapshot, no personal details) to `logs\bugs\`, then offers a second button to open the GitHub beta report form. |

What the ground is set for, the clock, the drying speed and the big-puddle look are kept for the next start. The ground look and On/Off last until the sim closes.

**Runway condition (RWYCC).** Below the ground card, the tablet shows advisory ICAO GRF / TALPA Runway Condition Codes (`6/6/6` Dry down to `1/1/1` Ice), braking action, and EFB surface labels for both **Grooved** and **Non-Grooved** runways, derived from Evaporate's physical water, snow, slush, and ice model (dry `6/6/6 Dry`; wet after rain or light rain `5/5/5 Wet`; moderate rain `5/5/5 Wet` grooved / `2/2/2 Standing Water (3 mm)` non-grooved; heavy rain `2/2/2 Standing Water (6 mm)`; snow <= -15 C `4/4/4 Compacted Snow`; snow > -15 C `3/3/3 Dry Snow`; active thaw `2/2/2 Slush (6 mm)`; freezing rain or frozen standing water `1/1/1 Ice`). Use the matching side from your airport chart when entering runway conditions into aircraft EFB performance calculators (such as PMDG or Fenix). Once liquid rain stops, both grooved and non-grooved runways return to `5/5/5 Wet` (crowned runways shed standing water even while flat aprons still hold puddles; snow, slush, and ice stay contaminated). While cruising with a SimBrief plan, it shows your destination (`(dest)`) so you can run landing performance before Top of Descent. This is advisory only: MSFS 2024 does not let add-ons change per-runway braking friction.

**Sim limitations (Real Snow).** Evaporate works with MSFS 2024's own Live Weather snow and cannot paint, deepen, or remove snow in Live Weather (MSFS has no SDK, SimConnect, or tablet API for Live Weather snow depth; only Custom Weather lets snow depth be changed directly). MSFS also does not report its drawn Live Weather snow depth to add-ons, so Evaporate reads real-world weather snow depth instead; if the two disagree at a specific airport, switch **Wet patches on snow** to **Normal** so bare pavement stays dry.

**About Sim date.** It works for sim dates from the year 2000 up to the real time; if your sim clock is ahead of the real time (more than 30 minutes) or before 2000, the ground is set for the real time instead (Live Weather shows today's weather), and the log says so. The airport's weather is looked up for your sim's date, so the first look can take up to about 15 seconds, and it is looked up again about every ten minutes. Evaporate follows the real airport reports (and the weather model for the recent months); the sim has its own weather for a past date, so the two can disagree. For dates more than about three months back only the airport's own reports are available, so an airport that sends none has little to go on and is likely to look dry. Rain that falls in your sim still wets the ground as it falls.

On the flight plan card, **SimBrief name or ID** is where you enter your SimBrief user name or Pilot ID (a keyboard is drawn on the tablet, so none of the sim's own keys are pressed). Evaporate then looks for your latest plan, when you are parked and the plan is under 12 hours old, and prepares the destination's ground before you arrive. It is kept in `settings.json` on your PC, only used to ask simbrief.com for your plan, and never shown back, written in the log or sent in a report.

## Engine spray fix

On wet ground the sim draws a water spray behind the engines, and it used to keep drawing it for as long as engine 1's fan turned at all: after you shut the engines down, the spray went on while the fans spun down. Evaporate keeps the ground wet after rain, so you saw this more often. **install.bat** now adds a small package to your Community folder, `evaporate-spray-fix`, in which that spray (and the swirl under the engines) shows only while an engine burns fuel (any of engines 1 to 4). It is made on your PC from your own sim's effect file: Evaporate ships no file of the sim and never changes the sim's own files, and deleting the folder undoes it. It applies to every aircraft that builds its effects from the sim's own templates when it loads. Some aircraft come with their effects pre-built into their own files (some iniBuilds aircraft do): those keep their own copy of the old rule, which only their makers can change.

- **After a sim update** Evaporate makes it again from the new file once the sim has closed, so the first flight after an update may still use the older copy.
- **Microsoft Store or Xbox copy:** if install.bat cannot find the sim's file, Evaporate makes the fix the first time it runs with the sim, and it shows from the next start. The log says what it did.
- **Another add-on that changes the sim's effect templates** (`VFX.xml`) and this fix can hide each other: only one of them is used.
- **Don't want it?** Put `"sprayFix": false` in `settings.json`; install.bat, or Evaporate itself once the sim has closed, takes it away.

## Settings (`settings.json`, optional)

| Setting | What it does |
| --- | --- |
| `simbrief` | Your SimBrief name or Pilot ID: your destination is prepared before you arrive. The tablet app can enter it for you (on the flight plan card) and keeps it here. |
| `dryingSpeed` | `"slower"` (about half speed), `"normal"` (the default) or `"faster"` (about double). The tablet app sets it and keeps your choice here. |
| `puddleLook` | How the whole ground looks while big puddles stand: `"off"`, `"damp"` (the default) or `"wet"`. The tablet app sets it and keeps your choice here. |
| `groundFor` | What the ground is set for (the tablet app has a switch for this too, and keeps your choice here). `"real"`: the real weather of the real time, whatever date your sim shows. `"sim"` (the default since 2.1.1): the real weather recorded for the date and time your sim shows, so a sim set to an earlier day gets the ground of that day; it follows your sim's clock from there, and `dryingClock` is not used. Sim dates from the year 2000 up to the real time work; a sim clock ahead of the real time (or before 2000) uses the real time instead. |
| `dryingClock` | How the ground dries after it is set (the tablet app has a switch for this too, and keeps your choice here). With `groundFor` at `"real"` it is always set from the real weather of the real time, whatever time your sim shows. `"sim"` (the default): it then dries as time passes in your sim, by the weather of the time of day your sim shows (a sim at midday dries it faster than a sim at night, even when it is evening for real), so a faster sim clock dries it faster and a pause stops it. `"real"`: it dries by the real time and the real weather. When your sim clock is within half an hour of the real one they are the same. |
| `sprayFix` | `false` takes the engine spray fix away (see above). It is on when this is not there. |
| `reportsRepo` | A folder linked to your own GitHub repository: each flight's log, and a bug file if the mod fails, are sent there, with your Windows user name, e-mail addresses and SimBrief details taken out. If that repository is public, anyone can read them. |

## Something wrong?

**The tablet says it is waiting for a flight and looking for the ground.** Evaporate first finds the ground in the sim's code and then needs a loaded flight, to see the ground in the sim's memory. Load a flight (wait until you can look around the cockpit) and give it a few minutes. If it stays like this, or says "Sim not recognised", do what is below.

**The tablet says "Sim not recognised", or stays on "Waiting for a flight" after your flight has loaded.** Evaporate did not find the ground in your copy of the sim (a sim update can cause this). Nothing is changed in your sim. To help get your copy supported, send a scan of it and a bug file:

1. With the sim open and a flight loaded and parked (wait until you can look around the cockpit; do not fly), double-click **scan-sim.bat** in this folder. It only reads: nothing in the sim is changed. It takes a few minutes at most, and the sim may stutter a little meanwhile. It saves `logs\sim-scan.txt`, which has no folder names, user name or e-mail in it.
2. Double-click **bug-report.bat**, type a few words about what happened (for example: Microsoft Store copy, flight loaded, tablet says Sim not recognised) and press Enter.
3. It saves a file in the `logs\bugs` folder, with the scan inside it, and shows one line about your sim: its version, and whether it is the Steam or the Microsoft Store copy. Your Windows user name, computer name and e-mail addresses are taken out of the file.
4. Send that file to the author, from the page where you got the mod. If you cannot attach it, paste the line about your sim into your comment.

**The ground looks wrong** (for example wet when the real weather was dry, or the sim's ground does not change at all). Set Evaporate to Off in the tablet's Options, which gives the sim its own ground back, and tell the author what you saw, with a bug file made as above.

**Evaporate does not start with the sim.** It should: `install.bat` puts it on the sim's startup list (`exe.xml`). That stops working when this folder is moved or renamed after installing, or when another add-on rewrites that list. Evaporate checks this by itself: when the sim will not start it, the tablet shows "Does not start with the sim" and says what to do (start it by hand with **start-evaporate.bat** to see that), and the log and the bug file say it too. Close the sim, run **install.bat** again from the folder you use now, read its last lines, and start the sim. If it still does not start, open `logs\evaporate-run.log`: a new line "started by the sim's startup list" means the sim did start it, and the lines after it say what happened. Without that line, the sim never started it. Either way, please send a bug file made as above.

**The tablet says "Not running".** Evaporate starts with the sim. Double-click **start-evaporate.bat** in this folder to start it by hand (it does nothing when Evaporate is already running). Then open `logs\evaporate-run.log` in this folder: its last lines say whether the start worked, or why it did not (if you deleted the `node` folder, it needs a Node.js 24 or newer installed on your PC). If the file is not there, close the sim and run **install.bat** again. If that log says Evaporate is running but the tablet still says "Not running", the tablet cannot reach it: open `http://127.0.0.1:8791/status` in a web browser on the same PC (a page of text there means Evaporate is answering), and please send the author a bug file made as above.

**The tablet says "No answer yet".** The tablet has asked Evaporate what it is doing, but nothing has come back yet. Evaporate may well be running, and it sets the ground without the tablet too. The tablet keeps asking, so leave the page open for a minute. If it stays like that, double-click **bug-report.bat** while the sim is still running and send the author the file it makes.

**The tablet says "Tablet problem".** Evaporate is running and answered, but the tablet could not read or show what it said. Evaporate itself keeps working. Please send the author a bug file made as above and, if you can, a picture of the tablet: its small "Details" line says what went wrong.

**An antivirus program warns about a file, or blocks it.** Version 1.1.0 built a small starter program, `evaporate-start.exe`, on your PC, and one antivirus program (Bitdefender) wrongly flagged it. Version 1.1.1 has no starter program: update as described under Install. `install.bat` still builds one helper program, `groundctl.exe` (in `helper\bin`), because something has to write the ground into the sim's memory, and a security program may distrust a program that does that, or one it has never seen. Since version 1.2.0 the same program also searches the sim's code for the ground, when the sim is not the copy it knows, and makes the scan file of `scan-sim.bat`; both only read the sim's memory. You can read what it does: its source is `helper\src\groundctl.cs` in this folder, and the rest of Evaporate is text files you can open too (apart from Node.js itself, in the `node` folder). Whether to allow it is your call. If your antivirus warns about a file, please tell the author which program and which file, from the page where you got the mod.

**The tablet says the helper program is missing, or could not start.** Some antivirus programs remove or block `groundctl.exe` after `install.bat` has built it. Since version 2.1.1 Evaporate builds it again by itself when it is missing; if that does not work either, the tablet stays on "Connecting" and says so. Let your antivirus allow the Evaporate folder, close the sim, and run `install.bat` again.

Any other problem: use the same bug-report.bat and send the file it makes.

## Remove

Close the sim, double-click **uninstall.bat**, then delete this folder.

Nothing stays behind in the sim. What Evaporate changes in the sim's memory lasts only while the sim runs: closing it forgets all of it, and when the mod stops while the sim is running it puts the sim's rain settings back first. (If its helper program is force-closed while the sim runs, the rain settings stay changed until the sim is restarted.) Uninstalling removes the tablet app, the engine spray fix and its line in `exe.xml`, and puts the list back as it was.

## Credits

Weather reports from aviationweather.gov (NOAA), with the Iowa State University archive as backup, and Open-Meteo where available (its free service is for non-commercial use). Airport positions from OurAirports. The sim connection uses node-simconnect; see `THIRD-PARTY.txt`. Evaporate runs on Node.js, a copy of which is in the `node` folder (MIT licence: see `node\LICENSE`).
