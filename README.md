# Evaporate

Keeps the airport ground in Microsoft Flight Simulator 2024 as wet as the real weather of the past days says it should be: damp, wet or puddled at your departure and destination, and drying naturally. It makes no rain, does not change the weather, and does not need the sim's Developer Mode.

## Read this before you use it

- **How it works, and the risk.** Evaporate changes three numbers in the running sim's memory (how wet the ground is, and how fast rain wets it and it dries), at places found by examining the sim's memory and program. Microsoft's Services Agreement, which the sim's terms include, does not allow reverse engineering its software, and says breaking its terms can lead to action against your Microsoft account. A post in the official forum's announcements also advises against tools that rewrite the sim's memory. **Use it at your own risk.**
- It works only with sim version **1.9.24.0**. After a sim update it changes nothing until it has been updated.
- It is an early version, tried on one PC (Steam) over several flights, the longest over ten hours.
- **Known limit:** some aircraft may keep spraying from the wet ground after the engines are shut down. Evaporate cannot switch that off.
- **Known limit:** after heavy rain, big puddles stay in the low spots of a real airport for days, long after the pavement itself has dried. The sim has one wetness number for the whole airport, so it cannot show dry pavement with a few big puddles: while big puddles stand, the whole ground looks damp, and no standing puddles show. How damp is a first guess (the tablet's Big puddles option changes it).

## What you need

- Windows 10 or 11 and Microsoft Flight Simulator 2024 (Steam; the Microsoft Store version is untested).
- [Node.js](https://nodejs.org) 24 or newer.

## Install

1. Unzip this folder somewhere it can stay (not inside the sim's folders).
2. Close the sim.
3. Double-click **install.bat**. It builds two small helper programs with the compiler built into Windows, adds the tablet app to the sim, and adds one line to the sim's startup list (`exe.xml`, saved first as `exe.xml.before-evaporate`). It asks for your SimBrief name or Pilot ID, which is optional (you can also enter it later in the tablet app).
4. Start the sim. Evaporate starts with it; the tablet in the cockpit has an Evaporate app that shows what the ground is set to and why, and has options (see below). Everything it does is also written to `logs/evaporate-run.log`.

## The tablet app

The Evaporate app on the cockpit tablet shows what the ground is set to and why, your flight plan, and the latest messages. Under **Options** you can choose:

| Option | Choices |
| --- | --- |
| Dries by | **Sim clock** (the default): the ground dries as time passes in your sim. **Real clock**: it dries by the real time and the real weather. |
| Drying speed | **Slower** (about half speed), **Normal** (the default), **Faster** (about double). Slower also leaves the ground wetter when you arrive, and faster drier. |
| Big puddles | How the whole ground looks while big puddles stand: **Off** (the ground dries as soon as the pavement does), **Damp** (the default), **Wet** (a first guess, and it looks quite wet). |
| Ground look | **Auto** (the default) follows the weather. **Dry**, **Damp**, **Wet** or **Soaked** hold the whole ground at that look, whatever the weather says, for a screenshot or a video. |
| Evaporate | **On** (the default) or **Off**. Off gives the sim its own ground back. |

The clock, the drying speed and the big-puddle look are kept for the next start. The ground look and On/Off last until the sim closes.

On the flight plan card, **SimBrief name or ID** is where you enter your SimBrief user name or Pilot ID (a keyboard is drawn on the tablet, so none of the sim's own keys are pressed). Evaporate then looks for your latest plan, when you are parked and the plan is under 12 hours old, and prepares the destination's ground before you arrive. It is kept in `settings.json` on your PC, only used to ask simbrief.com for your plan, and never shown back, written in the log or sent in a report.

## Settings (`settings.json`, optional)

| Setting | What it does |
| --- | --- |
| `simbrief` | Your SimBrief name or Pilot ID: your destination is prepared before you arrive. The tablet app can enter it for you (on the flight plan card) and keeps it here. |
| `dryingSpeed` | `"slower"` (about half speed), `"normal"` (the default) or `"faster"` (about double). The tablet app sets it and keeps your choice here. |
| `puddleLook` | How the whole ground looks while big puddles stand: `"off"`, `"damp"` (the default) or `"wet"`. The tablet app sets it and keeps your choice here. |
| `dryingClock` | How the ground dries after it is set (the tablet app has a switch for this too, and keeps your choice here). It is always set from the real weather of the real time, whatever time your sim shows. `"sim"` (the default): it then dries as time passes in your sim, by the weather of the time of day your sim shows (a sim at midday dries it faster than a sim at night, even when it is evening for real), so a faster sim clock dries it faster and a pause stops it. `"real"`: it dries by the real time and the real weather. When your sim clock is within half an hour of the real one they are the same. |
| `reportsRepo` | A folder linked to your own GitHub repository: each flight's log, and a bug file if the mod fails, are sent there, with your Windows user name, e-mail addresses and SimBrief details taken out. If that repository is public, anyone can read them. |

## Something wrong?

Run `node tools/bug-report.ts "what went wrong"` in this folder and send the file it makes (in `logs/bugs`) to the author, from the page where you got the mod.

## Remove

Close the sim, double-click **uninstall.bat**, then delete this folder.

Nothing stays behind in the sim. What Evaporate changes in the sim's memory lasts only while the sim runs: closing it forgets all of it, and when the mod stops while the sim is running it puts the sim's rain settings back first. (If its helper program is force-closed while the sim runs, the rain settings stay changed until the sim is restarted.) Uninstalling removes the tablet app and its line in `exe.xml`, and puts the list back as it was.

## Credits

Weather reports from aviationweather.gov (NOAA), with the Iowa State University archive as backup, and Open-Meteo where available (its free service is for non-commercial use). Airport positions from OurAirports. The sim connection uses node-simconnect; see `THIRD-PARTY.txt`.
