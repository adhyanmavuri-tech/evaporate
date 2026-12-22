// Evaporate's launcher: what the sim runs from its startup list (exe.xml), and what start-evaporate.bat runs by hand.
// It starts the mod in the background (no window) and ends. The mod waits for the sim and the flight, and stops when the
// sim closes. What this script has to say (that it started, or why it could not) goes into logs\evaporate-run.log, the
// mod's own log, so a tablet that says "not running" can be looked into.
//
// This is a plain text script, run by the Node.js that comes with the mod (the node folder) or, when that folder is not
// there, by the Node.js installed on this PC. There is no starter program to build or to run. It is written in old,
// plain JavaScript on purpose, so that even an old Node.js can run it far enough to say that it is too old.
'use strict'

var childProcess = require('child_process')
var fs = require('fs')
var path = require('path')

var project = path.resolve(__dirname, '..')

/** "v22.1.0" when this version of Node.js is older than 24 (null when it is new enough, or cannot be read). */
function tooOld(version) {
  var text = String(version).replace(/^v/, '')
  var major = parseInt(text.split('.')[0], 10)
  return major < 24 ? 'v' + text : null
}

function pad(n) {
  return (n < 10 ? '0' : '') + n
}

/** One line in the mod's log (the folder is made when it is not there yet); a log that cannot be written is not worth stopping for. */
function note(what) {
  try {
    var logs = path.join(project, 'logs')
    fs.mkdirSync(logs, { recursive: true })
    var now = new Date()
    fs.appendFileSync(path.join(logs, 'evaporate-run.log'), pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + '  ' + what + '\r\n')
  } catch (e) {
    // nothing to be done about it
  }
}

/** Whether two paths are the same file (letters in any case, long or short names). */
function same(a, b) {
  try {
    return fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase()
  } catch (e) {
    return false
  }
}

/** Starts the mod in the background, on the Node.js that is running this script. Gives 0 when it started and 1 when it could not. */
function start(byHand) {
  var script = path.join(project, 'src', 'control', 'run.ts')
  if (!fs.existsSync(script)) {
    note("could not start: the mod's program is not at " + script + ' (was the folder moved or deleted?)')
    return 1
  }
  var old = tooOld(process.versions.node)
  if (old) note('Node.js here is ' + old + '; Evaporate needs 24 or newer (nodejs.org), so it may not start')
  var ours = same(process.execPath, path.join(project, 'node', 'node.exe'))
  try {
    // detached and with no window: it goes on after this script has ended, and the sim does not wait for it
    var child = childProcess.spawn(process.execPath, [script, '--service'].concat(byHand ? ['--by-hand'] : []), { cwd: project, detached: true, stdio: 'ignore', windowsHide: true })
    if (!child.pid) {
      note('could not start: Node.js did not run (looked for it at ' + process.execPath + ')')
      return 1
    }
    child.on('error', function () {})
    child.unref()
    note((byHand ? 'started by hand (start-evaporate.bat)' : "started by the sim's startup list") + (ours ? ', with the Node.js that came with Evaporate' : ''))
    return 0
  } catch (e) {
    note('could not start: ' + e.message + ' (looked for Node.js at ' + process.execPath + ')')
    return 1
  }
}

if (require.main === module) process.exitCode = start(process.argv.indexOf('--by-hand') >= 0)

module.exports = { tooOld: tooOld, start: start }
