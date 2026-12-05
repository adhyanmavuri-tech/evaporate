# Evaporate

Keeps the airport ground in Microsoft Flight Simulator 2024 as wet as the real weather of the past days says it should be: damp, wet or puddled at your departure and destination, and drying naturally. It makes no rain, does not change the weather, and does not need the sim's Developer Mode.

## Read this before you use it

- **How it works, and the risk.** Evaporate changes three numbers in the running sim's memory (how wet the ground is, and how fast rain wets it and it dries), at places found by examining the sim's memory and program. Microsoft's Services Agreement, which the sim's terms include, does not allow reverse engineering its software, and says breaking its terms can lead to action against your Microsoft account. A post in the official forum's announcements also advises against tools that rewrite the sim's memory. **Use it at your own risk.**
- It works only with sim version **1.9.24.0 from Steam**. It finds the ground by the exact bytes of that program, so any other program is not recognised, even one with the same version number: users report that the **Microsoft Store and Xbox** copy of 1.9.24.0 does not work, because it is a different program. After a sim update it changes nothing until it has been updated. When it does not recognise your sim, it changes nothing in it, and the tablet says so ("Sim not recognised", with your sim's version and store).
- It has been tried on one PC (Steam) over several flights, the longest over ten hours. The Sim date option, added in version 1.1.0, has had much less use than that.
- **Known limit:** some aircraft may keep spraying from the wet ground after the engines are shut down. Evaporate cannot switch that off.
- **Known limit:** after heavy rain, big puddles stay in the low spots of a real airport for days, long after the pavement itself has dried. The sim has one wetness number for the whole airport, so it cannot show dry pavement with a few big puddles: while big puddles stand, the whole ground looks damp, and no standing puddles show. How damp is a first guess (the tablet's Big puddles option changes it).

## What you need

- Windows 10 or 11 and Microsoft Flight Simulator 2024 **from Steam, version 1.9.24.0**. The Microsoft Store and Xbox copy is not supported yet.
- Nothing else to install: the download carries its own copy of [Node.js](https://nodejs.org) 24, in the `node` folder with its licence, and Evaporate runs on that. If you delete that folder, Evaporate uses a Node.js 24 or newer installed on your PC instead, and install.bat says what to do when there is none (after installing Node.js, restart the PC or sign out and back in so Windows can find it).

To see which sim you have: in Steam, right-click the game, then Manage, then Browse local files; right-click `FlightSimulator2024.exe`, choose Properties and open the Details tab. The file version should read 1.9.24.0. (Not sure? Install it anyway: if your sim is not recognised, nothing is changed, and the tablet says so.)

## Install

1. Unzip this folder somewhere it can stay (not inside the sim's folders).
2. Close the sim.
3. Double-click **install.bat**. It builds one small helper program, `groundctl.exe`, from the source in `helper\src` with the compiler built into Windows, adds the tablet app to the sim, and adds one entry to the sim's startup list (`exe.xml`, saved first as `exe.xml.before-evaporate`). The entry runs the Node.js from the `node` folder on `tools\launch.cjs`, a short text script that starts Evaporate in the background. It asks for your SimBrief name or Pilot ID, which is optional (you can also enter it later in the tablet app).
4. Start the sim. Evaporate starts with it (a black window may flash for a moment as it starts, and closes by itself); the tablet in the cockpit has an Evaporate app that shows what the ground is set to and why, and has options (see below). Everything it does is also written to `logs/evaporate-run.log`.

**Updating from an older version.** Close the sim, unzip the new version over the old folder (your `settings.json` stays there) and run **install.bat** again. Version 1.1.1 takes out the starter program `evaporate-start.exe` that version 1.1.0 built. If Windows says a file is in use, restart the PC and try again.

## The tablet app

The Evaporate app on the cockpit tablet shows what the ground is set to and why, your flight plan, and the latest messages. Under **Options** you can choose:

| Option | Choices |
| --- | --- |
| Ground for | **Real time** (the default): the real weather of the real time, whatever date your sim shows. **Sim date**: the real weather recorded for the date and time your sim shows, so a sim set to an earlier day gets the ground of that day. It then follows your sim's clock, and "Dries by" is not used. |
| Dries by | **Sim clock** (the default): the ground dries as time passes in your sim. **Real clock**: it dries by the real time and the real weather. Not used while Ground for is Sim date. |
| Drying speed | **Slower** (about half speed), **Normal** (the default), **Faster** (about double). Slower also leaves the ground wetter when you arrive, and faster drier. |
| Big puddles | How the whole ground looks while big puddles stand: **Off** (the ground dries as soon as the pavement does), **Damp** (the default), **Wet** (a first guess, and it looks quite wet). |
| Ground look | **Auto** (the default) follows the weather. **Dry**, **Damp**, **Wet** or **Soaked** hold the whole ground at that look, whatever the weather says, for a screenshot or a video. |
| Evaporate | **On** (the default) or **Off**. Off gives the sim its own ground back. |

What the ground is set for, the clock, the drying speed and the big-puddle look are kept for the next start. The ground look and On/Off last until the sim closes.

**About Sim date.** It works for sim dates from the year 2000 up to two weeks ahead of today; any other date is set for the real time instead, and the log says so. The airport's weather is looked up for your sim's date, so the first look can take up to about 15 seconds, and it is looked up again about every ten minutes. Evaporate follows the real airport reports (and the weather model for the recent months); the sim has its own weather for a past date, so the two can disagree. For dates more than about three months back only the airport's own reports are available, so an airport that sends none has little to go on and is likely to look dry. Rain that falls in your sim still wets the ground as it falls.

On the flight plan card, **SimBrief name or ID** is where you enter your SimBrief user name or Pilot ID (a keyboard is drawn on the tablet, so none of the sim's own keys are pressed). Evaporate then looks for your latest plan, when you are parked and the plan is under 12 hours old, and prepares the destination's ground before you arrive. It is kept in `settings.json` on your PC, only used to ask simbrief.com for your plan, and never shown back, written in the log or sent in a report.

## Settings (`settings.json`, optional)

| Setting | What it does |
| --- | --- |
| `simbrief` | Your SimBrief name or Pilot ID: your destination is prepared before you arrive. The tablet app can enter it for you (on the flight plan card) and keeps it here. |
| `dryingSpeed` | `"slower"` (about half speed), `"normal"` (the default) or `"faster"` (about double). The tablet app sets it and keeps your choice here. |
| `puddleLook` | How the whole ground looks while big puddles stand: `"off"`, `"damp"` (the default) or `"wet"`. The tablet app sets it and keeps your choice here. |
| `groundFor` | What the ground is set for (the tablet app has a switch for this too, and keeps your choice here). `"real"` (the default): the real weather of the real time, whatever date your sim shows. `"sim"`: the real weather recorded for the date and time your sim shows, so a sim set to an earlier day gets the ground of that day; it follows your sim's clock from there, and `dryingClock` is not used. Sim dates from the year 2000 up to two weeks ahead of today work; any other date is set for the real time instead. |
| `dryingClock` | How the ground dries after it is set (the tablet app has a switch for this too, and keeps your choice here). With `groundFor` at `"real"` it is always set from the real weather of the real time, whatever time your sim shows. `"sim"` (the default): it then dries as time passes in your sim, by the weather of the time of day your sim shows (a sim at midday dries it faster than a sim at night, even when it is evening for real), so a faster sim clock dries it faster and a pause stops it. `"real"`: it dries by the real time and the real weather. When your sim clock is within half an hour of the real one they are the same. |
| `reportsRepo` | A folder linked to your own GitHub repository: each flight's log, and a bug file if the mod fails, are sent there, with your Windows user name, e-mail addresses and SimBrief details taken out. If that repository is public, anyone can read them. |

## Something wrong?

**The tablet says "Sim not recognised", or stays on "Waiting for a flight" after your flight has loaded.** Your copy of the sim is not the one Evaporate was made for. Nothing is changed in your sim. To help get it supported, make a bug file:

1. Double-click **bug-report.bat** in this folder.
2. Type a few words about what happened (for example: waiting for a flight, my flight is loaded) and press Enter.
3. It saves a file in the `logs\bugs` folder and shows one line about your sim: its version, and whether it is the Steam or the Microsoft Store copy. Your Windows user name, computer name and e-mail addresses are taken out of the file.
4. Send that file to the author, from the page where you got the mod. If you cannot attach it, paste the line about your sim into your comment.

**The tablet says "Not running".** Evaporate starts with the sim. Double-click **start-evaporate.bat** in this folder to start it by hand (it does nothing when Evaporate is already running). Then open `logs\evaporate-run.log` in this folder: its last lines say whether the start worked, or why it did not (if you deleted the `node` folder, it needs a Node.js 24 or newer installed on your PC). If the file is not there, close the sim and run **install.bat** again.

**An antivirus program warns about a file, or blocks it.** Version 1.1.0 built a small starter program, `evaporate-start.exe`, on your PC, and one antivirus program (Bitdefender) wrongly flagged it. Version 1.1.1 has no starter program: update as described under Install. `install.bat` still builds one helper program, `groundctl.exe` (in `helper\bin`), because something has to write the ground into the sim's memory, and a security program may distrust a program that does that, or one it has never seen. You can read what it does: its source is `helper\src\groundctl.cs` in this folder, and the rest of Evaporate is text files you can open too (apart from Node.js itself, in the `node` folder). Whether to allow it is your call. If your antivirus warns about a file, please tell the author which program and which file, from the page where you got the mod.

Any other problem: use the same bug-report.bat and send the file it makes.

## Remove

Close the sim, double-click **uninstall.bat**, then delete this folder.

Nothing stays behind in the sim. What Evaporate changes in the sim's memory lasts only while the sim runs: closing it forgets all of it, and when the mod stops while the sim is running it puts the sim's rain settings back first. (If its helper program is force-closed while the sim runs, the rain settings stay changed until the sim is restarted.) Uninstalling removes the tablet app and its line in `exe.xml`, and puts the list back as it was.

## Credits

Weather reports from aviationweather.gov (NOAA), with the Iowa State University archive as backup, and Open-Meteo where available (its free service is for non-commercial use). Airport positions from OurAirports. The sim connection uses node-simconnect; see `THIRD-PARTY.txt`. Evaporate runs on Node.js, a copy of which is in the `node` folder (MIT licence: see `node\LICENSE`).
