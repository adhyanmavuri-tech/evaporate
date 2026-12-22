/* Evaporate: the app in the sim's tablet. It reads what the running mod reports on this PC
   (http://127.0.0.1:8791/status) every two seconds, and has six choices (an Options card): what the ground is set for
   (the real time or the sim's date), the clock the ground dries by, the drying speed, the big-puddle look, the ground
   look, and Evaporate on or off. A tap asks the mod
   (http://127.0.0.1:8791/set?name=value); the mod keeps the first four for the next start. The flight plan card
   also has a box for the SimBrief name or Pilot ID (typed on a keyboard drawn on the page, handed to the mod at
   /simbrief?name=..., which keeps it). The app itself changes nothing in the sim. When the sim is a program the mod
   does not know, the mod says so (state "sim not supported", with the sim's version and store) and this page shows it.
   When nothing is there to answer, the page says "Not running"; when a question stays without an answer it says "No answer
   yet" (issue 8: the mod ran, but the tablet's questions seemed to get stuck); when the mod answers but the tablet cannot read or draw what it
   said, the page says that instead ("Tablet problem"), so the two are never mixed up again (issue 2: the mod ran, but an
   accented airport name, Nice-Cote d'Azur, left the tablet saying "Not running").
   Plain characters only: the tablet's font has no special symbols. */
(function () {
  var sdk = window.msfssdk;
  var efb = window.EFB_API;
  if (!sdk || !efb) {
    console.error('Evaporate: the tablet is not ready, the app was not added.');
    return;
  }
  var FSComponent = sdk.FSComponent;
  var BASE = 'http://127.0.0.1:8791';
  var URL = BASE + '/status';
  // how long a question may wait, in turns of the page's clock (2 s each): after QUIET turns the page says that no answer has
  // come, and after LONGEST turns a question that can be taken back is taken back
  var QUIET = 4;
  var LONGEST = 10;
  // this many questions asked with fetch may be stuck at once: fetch cannot take a question back here, and a browser only
  // sends a few at a time to one place, so stuck ones could keep all later ones from being sent
  var MOST_STUCK = 3;
  // the older way to ask. Unlike fetch, its questions can be taken back (cancel). It answers as fetch does
  function askOldWay(url, opts) {
    var x = new XMLHttpRequest();
    var sent = new Promise((done, fail) => {
      var lost = (why) => () => fail(new Error(why));
      x.open((opts && opts.method) || 'GET', url, true);
      x.timeout = 30000;
      x.onload = () => done({ ok: x.status >= 200 && x.status < 300, json: () => Promise.resolve(x.responseText).then((text) => JSON.parse(text)) });
      x.onerror = lost('the question did not get through');
      x.ontimeout = lost('no answer in time');
      x.onabort = lost('taken back');
      x.send();
    });
    sent.cancel = () => x.abort();
    return sent;
  }
  var DROP =
    '<path d="M13 1.5C14.8 4.2 17 7 18.4 9.3C17 8.7 9 8.7 7.6 9.3C9 7 11.2 4.2 13 1.5Z" fill="#43C0F0"/>' +
    '<path d="M6 13C5.1 14.8 4.7 16.4 4.7 17.9C4.7 22.4 8.4 25.8 13 25.8C17.6 25.8 21.3 22.4 21.3 17.9C21.3 16.4 20.9 14.8 20 13Z" fill="#ffffff"/>';
  var SNOWFLAKE =
    '<svg style="width:15px;height:15px;flex:none;margin-right:6px" viewBox="0 0 24 24" fill="none" stroke="#43C0F0" stroke-width="2" stroke-linecap="round">' +
    '<line x1="12" y1="2" x2="12" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/>' +
    '<line x1="5" y1="5" x2="19" y2="19"/><line x1="19" y1="5" x2="5" y2="19"/></svg>';
  // built into the app, so the icon shows even before the sim has loaded the package files
  var ICON = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="52" viewBox="0 0 26 27">' + DROP + '</svg>');

  var BLUE = '#43C0F0';
  var GREEN = '#3DD68C';
  var AMBER = '#FFA630';
  var MUTED = '#8FA6C4';
  var CARD = 'background:#14233B;border:1px solid #22375A;border-radius:16px;box-sizing:border-box;';

  function esc(x) {
    var s = String(x === null || x === undefined ? '' : x);
    // accented letters become plain ones, anything else the font cannot show becomes a space. The mod sends plain text
    // since 1.2.1; an older one may not, and the tablet's engine may lack the step that takes accents off, or fail in it
    // (then an accented letter becomes a space too, by the last step below)
    try {
      if (s.normalize) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    } catch (e) {
      // left as it is: the last step below turns what the font cannot show into spaces
    }
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[^\x20-\x7e]/g, ' ');
  }
  // the sim as the mod saw it: its version and which store it came from (an older mod says nothing)
  function simWords(sim) {
    var store = sim.edition === 'steam' ? 'Steam' : sim.edition === 'store' ? 'Microsoft Store or Xbox' : 'another store or folder';
    return 'version ' + esc(sim.version || 'unknown') + ', ' + store;
  }
  function look(v, puddles) {
    // big puddles still stand in the low spots long after the pavement itself has dried; the sim has one number
    // for the whole airport, so while only they are left it shows a damp ground (no standing puddles)
    var big = typeof puddles === 'number' && puddles >= 0.1;
    if (v >= 6) return 'Soaked, with puddles';
    if (v >= 3.7) return big ? 'Wet, big puddles' : 'Wet';
    if (v >= 3) return big ? 'Damp, big puddles' : 'Damp'; // below this the sim's ground still looks dry
    return 'Dry';
  }
  var TEXT_SCALES = { small: 0.85, normal: 1, large: 1.15 };
  function px(n, sc) {
    return Math.max(10, Math.round(n * (sc || 1)));
  }
  function layoutScale(ui) {
    var pref = ui && ui.textSize && TEXT_SCALES[ui.textSize] ? TEXT_SCALES[ui.textSize] : 1;
    var w = ui && typeof ui.width === 'number' && ui.width > 0 ? ui.width : 0;
    var fit = w > 0 && w < 740 ? Math.max(0.76, w / 820) : 1;
    return Math.max(0.7, Math.min(1.25, pref * fit));
  }
  // one button, lit when it is the one in use. What a tap does is written in its attributes and caught in one place (see
  // listen), so the page can be redrawn freely: data-do asks the mod, data-act and data-key work on the app's own page
  function tap(attrs, text, on, sc) {
    return '<div ' + attrs + (on ? ' data-on="1"' : '') + ' style="margin:0 ' + px(8, sc) + 'px 6px 0;padding:' + px(5, sc) + 'px ' + px(16, sc) + 'px;border-radius:12px;font-size:' + px(17, sc) + 'px;font-weight:700;cursor:pointer;border:1px solid ' +
      (on ? BLUE + ';background:' + BLUE + ';color:#0B1526' : '#22375A;background:#0B1526;color:' + MUTED) + '">' + text + '</div>';
  }
  function button(name, value, text, on, sc) {
    return tap('data-do="/set?' + name + '=' + value + '"', text, on, sc);
  }
  // the SimBrief name or Pilot ID is typed on a keyboard drawn on the page: the sim's own keys (the gear, say) are never
  // pressed, and it works with the mouse, a touch screen or a VR pointer
  var MAX_NAME = 40; // the mod keeps no more
  function key(label, attrs, width, sc) {
    return '<div ' + attrs + ' style="width:' + px(width, sc) + 'px;height:' + px(48, sc) + 'px;margin:3px;border-radius:10px;border:1px solid #22375A;background:#0B1526;color:#EAF2FB;font-size:' + px(22, sc) + 'px;font-weight:700;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer">' + label + '</div>';
  }
  function line(inner) {
    return '<div style="display:flex;flex-wrap:wrap;justify-content:center">' + inner + '</div>';
  }
  function letters(text, shift, sc) {
    return text.split('').map(function (c) {
      var ch = shift ? c.toUpperCase() : c;
      return key(ch, 'data-key="' + ch + '"', 62, sc);
    }).join('');
  }
  function keyboard(ui, sc) {
    var typed = ui.typing;
    return '<div style="margin-top:8px">' +
      '<div style="margin:0 0 8px 0;padding:10px 16px;border-radius:12px;background:#0B1526;border:1px solid ' + BLUE + ';font-size:' + px(26, sc) + 'px;min-height:34px;white-space:pre">' +
      (typed === '' ? '<span style="color:#5E7699;font-size:' + px(18, sc) + 'px">Type your SimBrief name or Pilot ID </span>' : esc(typed)) + '<span style="color:' + BLUE + '">|</span></div>' +
      line(letters('1234567890', false, sc)) +
      line(letters('qwertyuiop', ui.shift, sc)) +
      line(letters('asdfghjkl', ui.shift, sc)) +
      line(key(ui.shift ? 'Shift on' : 'Shift', 'data-act="shift"', 120, sc) + letters('zxcvbnm', ui.shift, sc) + key('Back', 'data-act="back"', 120, sc)) +
      line(key('_', 'data-key="_"', 62, sc) + key('-', 'data-key="-"', 62, sc) + key('.', 'data-key="."', 62, sc) + key('Space', 'data-key=" "', 220, sc) + key('Clear', 'data-act="clear"', 120, sc)) +
      '<div style="display:flex;justify-content:center;margin-top:8px">' + tap('data-act="cancel"', 'Cancel', false, sc) + tap('data-act="save"', 'Save', typed.replace(/ /g, '') !== '', sc) + '</div>' +
      '</div>';
  }
  // the SimBrief name: whether one is saved (the mod never tells the name itself), and the keyboard to enter or change it
  function simbriefRow(saved, ui, sc) {
    var typing = ui.typing !== null;
    var state = saved ? '<span style="color:' + GREEN + ';font-weight:700">Saved</span>' : '<span style="color:' + AMBER + ';font-weight:700">Not set</span>';
    return '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #22375A">' +
      '<div style="display:flex;align-items:center;flex-wrap:wrap">' +
      '<div style="width:' + px(190, sc) + 'px;flex:none;font-size:' + px(18, sc) + 'px;color:' + MUTED + '">SimBrief name or ID</div>' +
      '<div style="flex:1;min-width:80px;font-size:' + px(18, sc) + 'px">' + state + '</div>' +
      (typing ? '' : tap('data-act="open"', saved ? 'Change' : 'Enter name', !saved, sc) + (saved ? tap('data-do="/simbrief?name="', 'Remove', false, sc) : '')) + '</div>' +
      (typing ? keyboard(ui, sc) : '<div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:2px">' +
        (saved ? 'Used while you are parked and your plan is under 12 hours old. Kept on this PC only.' : 'Enter it and the destination is set on the way. Kept on this PC only.') + '</div>') +
      '</div>';
  }
  // a label with its buttons, and a line under it saying what the one in use means
  function row(label, name, list, current, hints, sc) {
    return '<div style="padding:10px 0 6px 0;border-top:1px solid #22375A">' +
      '<div style="display:flex;align-items:center;flex-wrap:wrap">' +
      '<div style="width:' + px(190, sc) + 'px;flex:none;font-size:' + px(18, sc) + 'px;color:' + MUTED + '">' + label + '</div>' +
      list.map(function (c) { return button(name, c[0], c[1], current === c[0], sc); }).join('') + '</div>' +
      (hints[current] ? '<div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:2px">' + hints[current] + '</div>' : '') + '</div>';
  }
  function sectionHeading(title, badgeText, sc) {
    return '<div style="display:flex;align-items:center;padding:12px 0 4px 0;border-top:1px solid #22375A">' +
      '<div style="font-size:' + px(15, sc) + 'px;font-weight:700;letter-spacing:0.04em;color:#EAF2FB;text-transform:uppercase">' + title + '</div>' +
      (badgeText ? '<div style="margin-left:8px;padding:1px 8px;border-radius:8px;font-size:' + px(12, sc) + 'px;font-weight:700;color:#0B1526;background:' + BLUE + '">' + badgeText + '</div>' : '') +
      '</div>';
  }
  function textSizeRow(ui, sc) {
    var cur = (ui && ui.textSize) || 'normal';
    var hints = {
      small: 'Smaller text, useful for the Small tablet size or VR.',
      normal: 'Default size (auto-fits when the tablet is set to Small).',
      large: 'Larger text for easier reading from across the cockpit.'
    };
    return '<div style="padding:10px 0 6px 0;border-top:1px solid #22375A">' +
      '<div style="display:flex;align-items:center;flex-wrap:wrap">' +
      '<div style="width:' + px(190, sc) + 'px;flex:none;font-size:' + px(18, sc) + 'px;color:' + MUTED + '">Text size</div>' +
      tap('data-act="text-small"', 'Small', cur === 'small', sc) +
      tap('data-act="text-normal"', 'Normal', cur === 'normal', sc) +
      tap('data-act="text-large"', 'Large', cur === 'large', sc) +
      '</div><div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:2px">' + hints[cur] + '</div></div>';
  }
  function reportRow(ui, sc) {
    var bug = ui && ui.bug ? ui.bug : null;
    return '<div style="padding:10px 0 6px 0;border-top:1px solid #22375A">' +
      '<div style="display:flex;align-items:center;flex-wrap:wrap">' +
      '<div style="width:' + px(190, sc) + 'px;flex:none;font-size:' + px(18, sc) + 'px;color:' + MUTED + '">Problem?</div>' +
      tap('data-act="bug"', bug && bug.busy ? 'Saving...' : 'Report a problem', false, sc) +
      (bug && bug.saved ? tap('data-act="open-bug-form"', 'Open GitHub form', true, sc) : '') +
      '</div>' +
      '<div style="font-size:' + px(15, sc) + 'px;color:' + (bug && bug.saved ? GREEN : '#5E7699') + ';margin-top:2px">' +
      (bug && bug.words ? esc(bug.words) : 'Saves a bug file first; a second button opens the report form.') +
      '</div></div>';
  }
  // what the pilot can choose; persistent settings survive restarts, pause and held look reset on sim restart
  function optionsCard(o, ui, sc) {
    var held = 'Held at this look until you pick Auto. It also resets when the sim restarts.';
    // with the sim's date the ground follows the sim's own clock, so the drying clock has nothing left to decide
    var unused = 'Not used while Ground for is Sim date: the ground follows your sim\'s clock.';
    var hasSnow = typeof o.realSnow === 'string';
    var padX = px(24, sc);
    return '<div style="' + CARD + 'padding:12px ' + padX + 'px 6px ' + padX + 'px;margin-bottom:14px">' +
      '<div style="font-size:' + px(16, sc) + 'px;color:' + MUTED + ';margin-bottom:2px">Options</div>' +
      // Ground for sits at the top as a shared setting above Real Wet Ground and Real Snow
      (typeof o.groundFor === 'string' ? row('Ground for', 'groundFor', [['real', 'Real time'], ['sim', 'Sim date']], o.groundFor, {
        real: 'The real weather of the real time, whatever date your sim shows.',
        sim: 'The real weather recorded for the date and time your sim shows.'
      }, sc) : '') +
      sectionHeading('Real Wet Ground', '', sc) +
      row('Dries by', 'drying', [['sim', 'Sim clock'], ['real', 'Real clock']], o.drying, o.groundFor === 'sim' ? { sim: unused, real: unused } : {
        sim: 'Dries as time passes in your sim, by the weather of its time of day.',
        real: 'Dries by the real time and weather, whatever your sim clock shows.'
      }, sc) +
      row('Drying speed', 'speed', [['slower', 'Slower'], ['normal', 'Normal'], ['faster', 'Faster']], o.speed, {
        slower: 'About half speed. It also changes how wet the ground is when you arrive.',
        normal: 'The weather\'s own speed.',
        faster: 'About double speed. It also changes how wet the ground is when you arrive.'
      }, sc) +
      row('Big puddles', 'puddles', [['off', 'Off'], ['damp', 'Damp'], ['wet', 'Wet']], o.puddles, {
        off: 'The ground dries as soon as the pavement does.',
        damp: 'While big puddles stand, the whole ground looks damp.',
        wet: 'While big puddles stand, the whole ground looks wet.'
      }, sc) +
      row('Ground look', 'look', [['auto', 'Auto'], ['dry', 'Dry'], ['damp', 'Damp'], ['wet', 'Wet'], ['soaked', 'Soaked']], o.look, {
        auto: 'Worked out from the weather.', dry: held, damp: held, wet: held, soaked: held
      }, sc) +
      (hasSnow ? sectionHeading('Real Snow', 'new', sc) +
        row('Real Snow', 'realSnow', [['on', 'On'], ['off', 'Off']], o.realSnow, {
          on: 'Keeps the sim\'s snow showing. Melting snow wets the ground.',
          off: 'Off: works like 1.2.4, except snowfall no longer counts as rain.'
        }, sc) +
        row('Wet patches on snow', 'snowPatches', [['fewer', 'Fewer'], ['normal', 'Normal'], ['more', 'More']], o.snowPatches || 'more', {
          fewer: 'How wet snowy ground looks near freezing: leans drier.',
          normal: 'Follows the weather model (leaves frozen snow dry).',
          more: 'Default. Adds light wet patches on snowy pavement, like plowed ramps.'
        }, sc) : '') +
      sectionHeading('General', '', sc) +
      row('Evaporate', 'power', [['on', 'On'], ['off', 'Off']], o.power, {
        on: 'Working: it sets the ground from the weather.',
        off: 'Paused: the sim has its own ground back.'
      }, sc) +
      textSizeRow(ui, sc) +
      reportRow(ui, sc) +
      '</div>';
  }
  function pill(text, colour, back, sc) {
    return '<div style="padding:' + px(7, sc) + 'px ' + px(18, sc) + 'px;border-radius:22px;font-size:' + px(19, sc) + 'px;font-weight:700;color:' + colour + ';background:' + back + ';white-space:nowrap">' + text + '</div>';
  }
  function chip(label, value, colour, sc) {
    return '<div style="margin:0 ' + px(12, sc) + 'px 8px 0;padding:' + px(8, sc) + 'px ' + px(16, sc) + 'px;border-radius:12px;background:#0B1526;font-size:' + px(17, sc) + 'px;color:' + MUTED + '">' + label +
      ' <span style="color:' + (colour || '#EAF2FB') + ';font-weight:700">' + value + '</span></div>';
  }
  function header(right, sc) {
    return '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">' +
      // sizes as styles: the tablet's engine ignores width and height written on a drawing
      '<svg style="width:' + px(40, sc) + 'px;height:' + px(42, sc) + 'px;flex:none" viewBox="0 0 26 27">' + DROP + '</svg>' +
      '<div style="display:flex;align-items:center;margin-left:' + px(6, sc) + 'px;flex:1;min-width:180px">' +
      '<div style="font-size:' + px(34, sc) + 'px;font-weight:700">Evaporate</div>' +
      '<div style="margin-left:10px;padding:3px 10px;border-radius:10px;font-size:' + px(14, sc) + 'px;font-weight:700;color:' + BLUE + ';background:#0B1526;border:1px solid #22375A;white-space:nowrap">2.1.1</div>' +
      '</div>' + right + '</div>';
  }
  function gauge(v, known, sc) {
    var round = 2 * Math.PI * 62;
    var part = known ? (Math.max(0, Math.min(10, v)) / 10) * round : 0;
    var sz = px(168, sc);
    return '<svg style="width:' + sz + 'px;height:' + sz + 'px;flex:none" viewBox="0 0 156 156">' +
      '<circle cx="78" cy="78" r="62" fill="none" stroke="#0B1526" stroke-width="15"/>' +
      (part > 1 ? '<circle cx="78" cy="78" r="62" fill="none" stroke="' + BLUE + '" stroke-width="15" stroke-linecap="round" stroke-dasharray="' + part.toFixed(1) + ' ' + round.toFixed(1) + '" transform="rotate(-90 78 78)"/>' : '') +
      '<text x="78" y="86" text-anchor="middle" font-size="42" font-weight="700" fill="#EAF2FB">' + (known ? v.toFixed(1) : '-') + '</text>' +
      '<text x="78" y="110" text-anchor="middle" font-size="14" fill="' + MUTED + '">of 10</text></svg>';
  }
  function snowBadgeSlot(snow, sc) {
    var text = snow && typeof snow.badge === 'string' ? snow.badge : '';
    var show = text !== '';
    // Fixed height slot so showing/hiding the snow badge never shifts the card layout
    return '<div data-slot="snow-badge" style="min-height:28px;margin-top:6px;display:flex;align-items:center;justify-content:center;visibility:' + (show ? 'visible' : 'hidden') + '">' +
      '<div style="display:flex;align-items:center;padding:3px 10px;border-radius:10px;background:#0B1526;border:1px solid #22375A;font-size:' + px(13, sc) + 'px;font-weight:700;color:#EAF2FB;text-align:center">' +
      SNOWFLAKE + '<span>' + (show ? esc(text) : 'Snow') + '</span></div></div>';
  }
  function now(s, sc) {
    var known = typeof s.ground === 'number';
    var v = known ? s.ground : 0;
    // with the ground set for the sim's date, the date it is worked out for is said (an older mod says nothing)
    var date = s.groundMode === 'sim' && s.moment ? ', sim date ' + esc(String(s.moment).slice(0, 10) + ' ' + String(s.moment).slice(11, 16)) + ' UTC' : '';
    var place = (s.airport ? 'Ground at ' + esc(s.airport) : 'In flight') + date;
    // until the mod has found the sim's ground it reads nothing from the sim, so "none" and "dry" would only be a guess: a dash then
    var rain = !known ? '-' : s.rain > 0 ? s.rain.toFixed(1) + ' mm/h' : 'none';
    // a sim the mod does not know: the mod's own words (its reason line) under a heading that says so, and which sim it saw
    var odd = s.state === 'sim not supported';
    var paused = s.state === 'paused';
    var connecting = s.state === 'connecting to the sim';
    var snow = !odd && !paused && known && s.snow && typeof s.snow === 'object' ? s.snow : null;
    var tag = snow && snow.featureTag ? esc(snow.featureTag) : 'Real Wet Ground';
    var headline = snow && snow.headline ? esc(snow.headline) : (known ? look(v, s.puddles) : odd ? 'Sim not recognised' : connecting ? 'Connecting' : 'Waiting');
    var sentence = snow && snow.sentence ? esc(snow.sentence) : esc(s.reason);
    var chipsHtml = '';
    if (odd && s.sim) chipsHtml += chip('Your sim', simWords(s.sim), AMBER, sc);
    if (!odd && s.sim && s.sim.found === true) chipsHtml += chip('Your sim', simWords(s.sim), '', sc);
    if (snow && Array.isArray(snow.chips) && snow.chips.length > 0) {
      chipsHtml += snow.chips.map(function (c) { return chip(esc(c.label), esc(c.value), c.accent ? BLUE : '', sc); }).join('');
    } else {
      chipsHtml += chip('Should be', typeof s.want === 'number' ? s.want.toFixed(1) : '-', '', sc) +
        chip('Rain in sim', rain, known && s.rain > 0 ? BLUE : '', sc) +
        chip('Sim reads', !known ? '-' : s.simWet === 1 ? 'wet' : 'dry', known && s.simWet === 1 ? BLUE : '', sc) +
        (typeof s.puddles === 'number' ? chip('Big puddles', Math.round(s.puddles * 100) + '% left', BLUE, sc) : '');
    }
    var padX = px(24, sc);
    return '<div style="display:flex;margin-bottom:14px">' +
      '<div style="' + CARD + 'width:' + px(210, sc) + 'px;flex:none;padding:' + px(12, sc) + 'px;display:flex;flex-direction:column;align-items:center;justify-content:center">' +
      gauge(v, known, sc) + snowBadgeSlot(snow, sc) + '</div>' +
      '<div style="' + CARD + 'flex:1;min-width:0;margin-left:' + px(14, sc) + 'px;padding:' + px(16, sc) + 'px ' + padX + 'px 8px ' + padX + 'px">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px">' +
      '<div style="font-size:' + px(18, sc) + 'px;color:' + MUTED + ';overflow-wrap:break-word">' + place + '</div>' +
      '<div data-tag="feature" style="padding:2px 10px;border-radius:10px;background:#0B1526;border:1px solid #22375A;font-size:' + px(13, sc) + 'px;font-weight:700;color:' + (tag === 'Real Wet Ground' ? MUTED : BLUE) + ';white-space:nowrap">' + tag + '</div>' +
      '</div>' +
      '<div style="font-size:' + px(38, sc) + 'px;font-weight:700;line-height:1.15;margin:2px 0 6px 0;overflow-wrap:break-word">' + headline + '</div>' +
      '<div style="font-size:' + px(19, sc) + 'px;line-height:1.35;margin-bottom:' + px(14, sc) + 'px;overflow-wrap:break-word">' + sentence + '</div>' +
      '<div style="display:flex;flex-wrap:wrap">' + chipsHtml + '</div></div></div>';
  }
  // the sim will not start Evaporate by itself next time: why, and what to do, in the mod's own words (an older mod says nothing)
  function startupCard(s, sc) {
    var st = s.startup;
    if (!st || st.ok !== false || typeof st.words !== 'string') return '';
    var padX = px(24, sc);
    return '<div data-card="startup" style="' + CARD + 'padding:12px ' + padX + 'px;margin-bottom:14px">' +
      '<div style="font-size:' + px(18, sc) + 'px;font-weight:700;color:' + AMBER + '">Does not start with the sim</div>' +
      '<div style="font-size:' + px(16, sc) + 'px;line-height:1.35;margin-top:4px;overflow-wrap:break-word">' + esc(st.words) + '</div></div>';
  }
  function rwyccColour(code) {
    if (code >= 6) return { fg: GREEN, bg: '#0F3D2A' };
    if (code === 5) return { fg: BLUE, bg: '#0D2E47' };
    if (code >= 3) return { fg: AMBER, bg: '#3D2A0F' };
    return { fg: '#FF6B6B', bg: '#3D151B' };
  }
  function rwyccSide(title, side, second, sc) {
    var col = rwyccColour(side.code);
    return '<div style="flex:1;min-width:0;' + (second ? 'margin-left:' + px(12, sc) + 'px;' : '') + 'padding:' + px(10, sc) + 'px ' + px(14, sc) + 'px;border-radius:12px;background:#0B1526;border:1px solid #22375A">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px">' +
      '<div style="font-size:' + px(13, sc) + 'px;font-weight:700;letter-spacing:0.04em;color:' + MUTED + '">' + title + '</div>' +
      '<div style="padding:2px ' + px(10, sc) + 'px;border-radius:10px;font-size:' + px(15, sc) + 'px;font-weight:700;color:' + col.fg + ';background:' + col.bg + ';white-space:nowrap">' + esc(side.codeText) + '</div>' +
      '</div>' +
      '<div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px;margin-top:5px">' +
      '<div style="font-size:' + px(18, sc) + 'px;font-weight:700;color:#EAF2FB;margin-right:8px;overflow-wrap:break-word">' + esc(side.surface) + '</div>' +
      '<div style="font-size:' + px(15, sc) + 'px;color:' + MUTED + ';white-space:nowrap;flex-shrink:0">' + esc(side.braking) + '</div>' +
      '</div></div>';
  }
  function rwyccCard(s, sc) {
    if (s.state === 'sim not supported' || s.state === 'paused' || typeof s.ground !== 'number') return '';
    var rw = s.rwycc;
    if (!rw || !rw.grooved || !rw.nonGrooved) return '';
    var tag = rw.airport ? ' - ' + esc(rw.airport) + (rw.isDestination ? ' (dest)' : '') : '';
    var padX = px(20, sc);
    return '<div data-card="rwycc" style="' + CARD + 'padding:12px ' + padX + 'px 14px ' + padX + 'px;margin-bottom:14px">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px">' +
      '<div style="font-size:' + px(16, sc) + 'px;font-weight:700;color:#EAF2FB">Runway condition (RWYCC)' + tag + '</div>' +
      '<div style="font-size:' + px(13, sc) + 'px;color:#5E7699;white-space:nowrap">Advisory for EFB performance</div>' +
      '</div>' +
      '<div style="display:flex">' +
      rwyccSide('GROOVED', rw.grooved, false, sc) +
      rwyccSide('NON-GROOVED', rw.nonGrooved, true, sc) +
      '</div></div>';
  }
  function flight(s, ui, sc) {
    // an older mod does not say whether a name is saved, and cannot keep one: no box then
    var row = typeof s.simbriefSaved === 'boolean' ? simbriefRow(s.simbriefSaved, ui, sc) : '';
    var padX = px(24, sc);
    if (!s.destination) {
      return '<div style="' + CARD + 'padding:14px ' + padX + 'px;margin-bottom:14px">' +
        '<div style="font-size:' + px(19, sc) + 'px;font-weight:700">No current flight plan</div>' +
        '<div style="font-size:' + px(16, sc) + 'px;color:' + MUTED + ';margin-top:4px;overflow-wrap:break-word">' + (s.simbriefSaved === false ? 'Enter your SimBrief name below, then make' : 'Make') +
        ' a SimBrief plan from this airport (under 12 hours old) and the destination is set on the way.</div>' + row + '</div>';
    }
    var total = s.totalKm > 0 ? s.totalKm : 1;
    var done = typeof s.toGoKm === 'number' ? Math.max(0, Math.min(1, 1 - s.toGoKm / total)) : 0;
    var setFrom = Math.max(0, Math.min(1, 1 - 260 / total));
    return '<div style="' + CARD + 'padding:14px ' + padX + 'px;margin-bottom:14px">' +
      '<div style="display:flex;align-items:center">' +
      '<div style="font-size:' + px(28, sc) + 'px;font-weight:700">' + esc(s.departure) + '</div>' +
      '<div style="flex:1;height:8px;margin:0 ' + px(18, sc) + 'px;background:#0B1526;border-radius:4px;position:relative">' +
      '<div style="position:absolute;left:0;top:0;height:8px;border-radius:4px;background:' + BLUE + ';width:' + (done * 100).toFixed(1) + '%"></div>' +
      '<div style="position:absolute;top:-6px;height:20px;width:3px;background:' + AMBER + ';left:' + (setFrom * 100).toFixed(1) + '%"></div>' +
      '<div style="position:absolute;top:-5px;width:18px;height:18px;margin-left:-9px;border-radius:9px;background:#ffffff;left:' + (done * 100).toFixed(1) + '%"></div>' +
      '</div><div style="font-size:' + px(28, sc) + 'px;font-weight:700">' + esc(s.destination) + '</div></div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:6px;font-size:' + px(17, sc) + 'px;color:' + MUTED + ';margin-top:10px">' +
      '<div style="flex:1;min-width:180px">' + (typeof s.toGoKm === 'number' ? Math.round(s.toGoKm * 0.539957) + ' nm to go' : '') + (s.eta ? ', arriving about ' + esc(s.eta.slice(11, 16)) + ' UTC' : '') + '</div>' +
      '<div><span style="color:' + AMBER + '">|</span> destination ground set from here</div></div>' + row + '</div>';
  }
  // the newest few different messages: repeats and "looking up" notes say nothing new
  function news(log) {
    var seen = {};
    var out = [];
    for (var i = log.length - 1; i >= 0 && out.length < 3; i--) {
      var m = /^(\d\d:\d\d):\d\d\s+(.*)$/.exec(log[i]);
      var text = m ? m[2] : log[i];
      if (/^Looking up /.test(text) || seen[text]) continue;
      seen[text] = true;
      out.push({ time: m ? m[1] : '', text: text.length > 190 ? text.slice(0, 187) + '...' : text });
    }
    return out;
  }
  function activity(s, sc) {
    var rows = news(s.log || []);
    if (!rows.length) return '';
    var padX = px(24, sc);
    return '<div style="' + CARD + 'padding:10px ' + padX + 'px 6px ' + padX + 'px">' +
      '<div style="font-size:' + px(16, sc) + 'px;color:' + MUTED + ';margin-bottom:4px">Latest</div>' +
      rows.map(function (r) {
        return '<div style="display:flex;padding:6px 0;border-top:1px solid #22375A">' +
          '<div style="width:' + px(62, sc) + 'px;flex-shrink:0;font-size:' + px(16, sc) + 'px;line-height:1.35;color:' + BLUE + '">' + esc(r.time) + '</div>' +
          '<div style="flex:1;min-width:0;font-size:' + px(16, sc) + 'px;line-height:1.35;overflow-wrap:break-word">' + esc(r.text) + '</div></div>';
      }).join('') + '</div>';
  }
  // the mod answered, but the tablet could not read what it said, or could not draw it. Said as such, so it is not taken for
  // "Not running" (issue 2); `e` is what went wrong, shown small for the bug report. Built from fixed text, so it cannot
  // fail in turn
  function trouble(step, e, sc) {
    var why = '';
    try {
      why = esc(String((e && e.message) || e || '').slice(0, 160));
    } catch (x) {
      why = '';
    }
    return header(pill('Tablet problem', AMBER, '#3D2A0F', sc), sc) +
      '<div style="' + CARD + 'padding:22px 26px;font-size:' + px(20, sc) + 'px;line-height:1.55;overflow-wrap:break-word">' +
      'Evaporate answered, but this tablet could not ' + (step === 'read' ? 'read' : 'show') + ' what it said. Evaporate itself keeps working.' +
      '<br/>Please tell the author: double-click <b>bug-report.bat</b> in the mod\'s folder and send the file it makes.' +
      (why ? '<div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:10px">Details: ' + why + '</div>' : '') + '</div>';
  }
  // a question is on its way, and no answer has come: not the same as "Not running", because the mod may well be running (issue 8)
  function noAnswer(s, sc) {
    var first = s.trouble === 'first';
    return header(pill(first ? 'Connecting' : 'No answer yet', AMBER, '#3D2A0F', sc), sc) +
      '<div style="' + CARD + 'padding:22px 26px;font-size:' + px(20, sc) + 'px;line-height:1.55;overflow-wrap:break-word">' +
      (first
        ? 'Asking Evaporate what it is doing.'
        : 'This tablet has asked Evaporate what it is doing, but no answer has come yet. It keeps asking, so you can leave this page open.' +
          '<br/>Evaporate may well be running: it sets the ground without the tablet too.' +
          '<br/>If this page stays like this, double-click <b>bug-report.bat</b> in the mod\'s folder while the sim is still running, and send the file it makes to the author.' +
          '<div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:10px">Details: questions without an answer: ' + (Number(s.missed) || 1) + '</div>') + '</div>';
  }
  // `ui` is what the page itself remembers: the SimBrief name being typed (null: no keyboard), shift, bug state, textSize, and width
  function page(s, ui) {
    var sc = layoutScale(ui);
    if (s && (s.trouble === 'first' || s.trouble === 'quiet')) return noAnswer(s, sc);
    if (s && s.trouble && s.trouble !== 'none') return trouble(s.trouble, s.why, sc);
    if (!s || s.trouble === 'none') {
      var why = s && s.why ? esc(String(s.why.message || s.why).slice(0, 160)) : '';
      return header(pill('Not running', AMBER, '#3D2A0F', sc), sc) +
        '<div style="' + CARD + 'padding:22px 26px;font-size:' + px(20, sc) + 'px;line-height:1.55;overflow-wrap:break-word">' +
        'Evaporate is not running on this PC.<br/>It starts with the sim. If it did not, double-click <b>start-evaporate.bat</b> in the mod\'s folder.' +
        '<br/>If it never starts by itself, close the sim and run <b>install.bat</b> again from the folder you use now.' +
        '<br/>It needs Node.js 24 or newer (nodejs.org). The last lines of <b>logs\\evaporate-run.log</b> in the mod\'s folder say why it did not start.' +
        '<br/>If that log says it is running, this tablet cannot reach it: please double-click <b>bug-report.bat</b> there and send the file it makes to the author.' +
        (why ? '<div style="font-size:' + px(15, sc) + 'px;color:#5E7699;margin-top:10px">Details: ' + why + '</div>' : '') + '</div>';
    }
    var running = s.state === 'running';
    var state = esc(s.state);
    return header(running ? pill('Running', GREEN, '#0F3D2A', sc) : pill(state.charAt(0).toUpperCase() + state.slice(1), AMBER, '#3D2A0F', sc), sc) +
      now(s, sc) + startupCard(s, sc) + rwyccCard(s, sc) + flight(s, ui, sc) + (s.options ? optionsCard(s.options, ui, sc) : '') + activity(s, sc) +
      '<div style="font-size:' + px(13, sc) + 'px;color:#5E7699;margin-top:8px">Weather: airport reports (Iowa State archive) and Open-Meteo.com</div>';
  }

  var View = (function (Base) {
    return class EvaporateView extends Base {
      constructor(props) {
        super(props);
        this.root = FSComponent.createRef();
        this.timer = null;
        this.shown = '';
        this.last = null; // the status drawn last
        this.typing = null; // the SimBrief name being typed (null: the keyboard is closed)
        this.shift = false; // the next letter typed is a capital
        this.bug = null; // two-step Report a problem state ({ busy, saved, words })
        this.textSize = 'normal';
        try {
          var savedSize = window.localStorage && window.localStorage.getItem('evaporate_text_size');
          if (savedSize && TEXT_SCALES[savedSize]) this.textSize = savedSize;
        } catch (e) {}
        this._onResize = null;
        this.waiting = null; // the question that has no answer yet
        this.asked = 0; // how many questions were asked
        this.heard = 0; // the number of the latest question that was answered
        this.missed = 0; // how many questions in a row got no answer (told to the mod, for its log)
        this.oldWay = false; // ask the older way (see askOldWay)
        this.lost = 0; // questions asked with fetch that were given up but are still stuck
      }
      onAfterRender() {
        var el = this.root.getOrDefault();
        if (el && el.addEventListener) this.listen(el);
        if (typeof window !== 'undefined' && window.addEventListener) {
          this._onResize = () => this.redraw();
          window.addEventListener('resize', this._onResize);
        }
        this.draw({ trouble: 'first' });
        this.poll();
        this.timer = setInterval(() => this.poll(), 2000);
      }
      // one listener for the whole page: it is redrawn from text, so the buttons cannot hold their own
      listen(el) {
        el.addEventListener('click', (e) => {
          var t = e && e.target;
          var read = (name) => (t.getAttribute ? t.getAttribute(name) : null);
          while (t && t !== el) {
            var go = read('data-do');
            if (go) {
              this.pick(go);
              return;
            }
            var act = read('data-act');
            if (act) {
              this.act(act);
              return;
            }
            var ch = read('data-key');
            if (ch) {
              this.type(ch);
              return;
            }
            t = t.parentNode;
          }
        });
      }
      // a switch: asks the mod for something (a place on its own address), then shows at once what it says now
      pick(go) {
        if (typeof go !== 'string' || go.charAt(0) !== '/') return Promise.resolve();
        return this.call(BASE + go, { cache: 'no-store' }).catch(() => null).then(() => this.poll(true));
      }
      // one key of the SimBrief keyboard
      type(ch) {
        if (this.typing === null || typeof ch !== 'string' || ch.length !== 1 || this.typing.length >= MAX_NAME) return;
        this.typing += ch;
        this.shift = false;
        this.redraw();
      }
      // page actions: SimBrief keyboard, text size, and two-step Report a problem
      act(name) {
        if (name === 'text-small' || name === 'text-normal' || name === 'text-large') {
          this.textSize = name.slice(5);
          try {
            if (window.localStorage) window.localStorage.setItem('evaporate_text_size', this.textSize);
          } catch (e) {}
          this.redraw();
          return Promise.resolve();
        }
        if (name === 'bug') {
          return this.saveBug();
        }
        if (name === 'open-bug-form') {
          return this.openBugForm();
        }
        if (name === 'open') {
          this.typing = '';
          this.shift = false;
        } else if (this.typing === null) {
          return Promise.resolve();
        } else if (name === 'save') {
          return this.save();
        } else if (name === 'cancel') {
          this.typing = null;
        } else if (name === 'back') {
          this.typing = this.typing.slice(0, -1);
        } else if (name === 'clear') {
          this.typing = '';
        } else if (name === 'shift') {
          this.shift = !this.shift;
        } else {
          return Promise.resolve();
        }
        this.redraw();
        return Promise.resolve();
      }
      saveBug() {
        this.bug = { busy: true, saved: false, words: 'Saving bug file...' };
        this.redraw();
        return this.call(BASE + '/bug-report', { method: 'POST', cache: 'no-store' })
          .then((r) => Promise.resolve(r).then((a) => a.json()))
          .then((res) => {
            this.bug = { busy: false, saved: !!(res && res.ok), words: (res && res.words) || 'Bug file saved.' };
            this.redraw();
          })
          .catch(() => {
            this.bug = { busy: false, saved: false, words: 'Could not save bug file. Double-click bug-report.bat in the mod folder.' };
            this.redraw();
          });
      }
      openBugForm() {
        return this.call(BASE + '/open-report-form', { method: 'POST', cache: 'no-store' })
          .then((r) => Promise.resolve(r).then((a) => a.json()))
          .then((res) => {
            this.bug = { busy: false, saved: true, words: (res && res.words) || 'Opened the GitHub report form in your browser.' };
            this.redraw();
          })
          .catch(() => {
            this.bug = { busy: false, saved: true, words: 'Could not open the browser. Open github.com/adhyanmavuri-tech/evaporate/issues and attach the saved file.' };
            this.redraw();
          });
      }
      // hands what was typed to the mod, which keeps it and looks for the plan; the keyboard closes once the mod has taken it
      save() {
        var text = this.typing;
        if (text === null || text.trim() === '') return Promise.resolve();
        return this.call(BASE + '/simbrief?name=' + encodeURIComponent(text), { cache: 'no-store' })
          .then((r) => {
            if (r && r.ok === false) throw new Error('the mod did not take it');
            this.typing = null;
            this.shift = false;
            return this.poll(true);
          })
          .catch(() => this.redraw()); // not taken: what was typed stays on the keyboard
      }
      redraw() {
        this.draw(this.last);
      }
      // one question to the mod, the way that is in use now
      call(url, opts) {
        return this.oldWay ? askOldWay(url, opts) : fetch(url, opts);
      }
      // the next question goes the other way; but not with fetch while too many of its questions are stuck
      otherWay() {
        this.oldWay = typeof XMLHttpRequest === 'function' && (!this.oldWay || this.lost >= MOST_STUCK);
      }
      // stops waiting for a question: it is taken back, or (asked with fetch) left alone, and then a late answer still counts
      giveUp(q) {
        if (q.cancel) {
          q.over = true;
          q.cancel();
        } else {
          q.stuck = true;
          this.lost++;
        }
      }
      // asks the mod what it is doing, one question at a time, so stuck ones do not pile up (issue 8). `now` asks again at
      // once, after a tap. Nothing there to answer: "Not running". No answer for a while: "No answer yet". An answer the
      // tablet cannot read: a page that says so (issue 2)
      poll(now) {
        var q = this.waiting;
        if (q && !now) {
          q.turns++;
          if (q.turns === QUIET) {
            this.missed++;
            this.draw({ trouble: 'quiet', missed: this.missed });
          }
          if (q.turns < (q.cancel ? LONGEST : QUIET)) return q.done;
          this.giveUp(q);
          this.otherWay();
        } else if (q) {
          this.giveUp(q);
        }
        return this.ask();
      }
      ask() {
        var n = ++this.asked;
        var q = { turns: 0, over: false, stuck: false, cancel: null, done: null };
        var ended = () => {
          if (q.stuck) {
            q.stuck = false;
            this.lost--;
          }
          if (this.waiting !== q) return false;
          this.waiting = null;
          return true;
        };
        var heard = (s) => {
          ended();
          if (q.over || n < this.heard) return; // a newer question was answered already
          this.heard = n;
          this.missed = 0;
          this.draw(s);
        };
        var failed = (e) => {
          if (!ended() || q.over) return; // a newer question is on its way
          this.missed++;
          this.otherWay();
          this.draw({ trouble: 'none', why: e });
        };
        this.waiting = q;
        var sent;
        try {
          sent = this.call(URL + (this.missed ? '?missed=' + this.missed : ''), { cache: 'no-store' });
        } catch (e) {
          sent = Promise.reject(e);
        }
        q.cancel = sent.cancel || null;
        q.done = sent
          .then((r) => Promise.resolve(r).then((a) => a.json()).then(heard, (e) => heard({ trouble: 'read', why: e })), failed)
          .catch(() => {}); // only the page itself failed (see draw): nothing more to show
        return q.done;
      }
      draw(s) {
        this.last = s;
        var el = this.root.getOrDefault();
        if (!el) return;
        var width = typeof el.clientWidth === 'number' ? el.clientWidth : 0;
        var ui = { typing: this.typing, shift: this.shift, bug: this.bug, textSize: this.textSize, width: width };
        if (el.style) {
          var side = width > 0 && width < 740 ? '16px' : '30px';
          el.style.paddingLeft = side;
          el.style.paddingRight = side;
        }
        var html;
        try {
          html = page(s, ui);
        } catch (e) {
          // what the mod said could not be drawn: the page says so, rather than "Not running" (issue 2)
          html = trouble('show', e, layoutScale(ui));
        }
        // only redraw when something changed, and keep the place the pilot has scrolled to
        if (html !== this.shown) {
          this.shown = html;
          var top = el.scrollTop;
          el.innerHTML = html;
          if (top) el.scrollTop = top;
        }
      }
      onOpen() {}
      onClose() {}
      onResume() { this.poll(true); }
      onPause() {}
      onUpdate() {}
      registerViews() {}
      routeGamepadInteractionEvent() { return false; }
      handlePageKeyAction() {}
      render() {
        // the top padding clears the tablet's status bar; the view itself ends above the tablet's bottom bar
        return FSComponent.buildComponent('div', { ref: this.root, style: 'width:100%;height:100%;box-sizing:border-box;padding:50px 30px 20px 30px;overflow-y:auto;background:#0B1526;color:#EAF2FB' });
      }
      destroy() {
        if (this.timer) clearInterval(this.timer);
        if (this.waiting) this.giveUp(this.waiting);
        if (this._onResize && typeof window !== 'undefined' && window.removeEventListener) {
          window.removeEventListener('resize', this._onResize);
        }
        super.destroy();
      }
    };
  })(sdk.DisplayComponent);

  class Evaporate {
    constructor() {
      this.available = sdk.Subject.create(true);
      this.BootMode = 0; // cold: created when first opened
      this.SuspendMode = 0; // sleeps when another app is shown
      this.favoriteIndex = -1;
      this.options = {};
      this.isReady = false;
    }
    _install(props) {
      this.bus = props.bus;
      this.options = props.options || {};
      this.favoriteIndex = props.favoriteIndex === undefined ? -1 : props.favoriteIndex;
      this.isReady = true;
      Coherent.trigger('EFB_APP_INSTALLED', this.name, this.internalName, '1.0.3', this.getVersion());
      return Promise.resolve();
    }
    install() { return Promise.resolve(); }
    get name() { return 'Evaporate'; }
    get internalName() { return 'Evaporate'; }
    get icon() { return ICON; }
    get compatibleAircraftModels() { return undefined; }
    getIsSearchable() { return true; }
    getIsFavoritable() { return true; }
    getVersion() { return '2.1.1'; }
    render() { return FSComponent.buildComponent(View, { bus: this.bus }); }
  }

  efb.use(Evaporate);
})();
