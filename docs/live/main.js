// Wires the mock data sources and the settings panel to the ported view, and drives the
// 1 Hz redraw. See agent_docs/plan-web-port.md.

import { Dc, clearFontCaches } from './dc.js';
import { AnalogView } from './analog-view.js';
import { state, onRequestUpdate } from './mock.js';

// marq2aviator: 390x390, so REF_RADIUS = 195 is exact and the .mc's hardcoded pixel offsets
// (cy - 16, cy + 22, ...) land where they were tuned. The viewBox scales that to any size.
var SIZE = 390;

var SVG_NS = 'http://www.w3.org/2000/svg';
var svg = document.getElementById('face');
var frame = document.createElementNS(SVG_NS, 'g');
svg.setAttribute('viewBox', '0 0 ' + SIZE + ' ' + SIZE);
svg.appendChild(frame);

var dc = new Dc(frame, SIZE, SIZE);
var view = new AnalogView();

function render() {
  view.onUpdate(dc);
}

// --- settings panel -------------------------------------------------------------------

// Option lists mirror resources/settings/settings.xml. Conventions: -1 = Default (use the
// code default), -2 = None/Off.
var COLOR_ACCENT = [[-1, 'Default'], [0xffaa00, 'Amber'], [0xffffff, 'White'], [0xff3030, 'Red'],
  [0xff6600, 'Orange'], [0xffdd00, 'Yellow'], [0x33cc33, 'Green'], [0x00ddff, 'Cyan'],
  [0x3399ff, 'Blue'], [0xbb66ff, 'Purple'], [0xff55aa, 'Pink']];
var COLOR_DATA = [[-1, 'Default'], [0xaaaaaa, 'Light gray'], [0xcccccc, 'Silver'],
  [0xffffff, 'White'], [0x777777, 'Dark gray'], [0xffaa00, 'Amber'], [0x00ddff, 'Cyan']];
var COLOR_ARC = [[-1, 'Default'], [-2, 'None'], [0x777777, 'Dark gray'], [0xaaaaaa, 'Light gray'],
  [0xffffff, 'White'], [0xffaa00, 'Amber']];
var TICK_COLS = [[0xffffff, 'White'], [0xcccccc, 'Silver'], [0xaaaaaa, 'Light gray'],
  [0x777777, 'Dark gray'], [0x444444, 'Darker gray'], [0xffaa00, 'Amber'], [0xff3030, 'Red'],
  [0xff6600, 'Orange'],
  [0xffdd00, 'Yellow'], [0x33cc33, 'Green'], [0x00ddff, 'Cyan'], [0x3399ff, 'Blue'],
  [0xbb66ff, 'Purple'], [0xff55aa, 'Pink']];
var COLOR_TICK = [[-1, 'Default'], [-2, 'None']].concat(TICK_COLS);
var COLOR_TICK_MAJOR = [[-1, 'Default (same as 1-sec)'], [-2, 'None']].concat(TICK_COLS);
var TZS = [[-1, 'Default'], [-2, 'None'], [0, 'UTC'], [1, 'London'], [2, 'Stockholm'],
  [3, 'Tehran'], [4, 'Dubai'], [5, 'India'], [6, 'Tokyo'], [7, 'Sydney'], [8, 'New York'],
  [9, 'Los Angeles'], [10, 'Chicago'], [11, 'Sao Paulo'], [12, 'Moscow'], [13, 'Shanghai'],
  [14, 'Bangkok'], [15, 'Auckland'], [16, 'Honolulu'], [17, 'Pago Pago'], [18, 'Anchorage'],
  [19, 'Denver'], [20, 'Halifax'], [21, 'Azores'], [22, 'Athens'], [23, 'Karachi'],
  [24, 'Dhaka'], [25, 'Adelaide'], [26, 'Noumea'], [27, 'CET'], [28, 'US East'],
  [29, 'US Central'], [30, 'US Mountain'], [31, 'US Pacific']];

var SETTINGS = [
  ['accentColor', 'Accent colour', COLOR_ACCENT],
  ['dataColor', 'Data colour', COLOR_DATA],
  ['moonArcColor', 'Moon ring', COLOR_ARC],
  ['moonImage', 'Moon image', [[0, 'Moon'], [1, 'Cat'], [2, 'Fox'], [3, 'Polar bear'], [4, 'Seal']]],
  ['secTickColor', '1-second ticks', COLOR_TICK],
  ['secMajorColor', '5-second marks', COLOR_TICK_MAJOR],
  ['tz', 'World clock (SW)', TZS],
  ['compN', 'N field', [[-1, 'Default (HR)'], [-2, 'None'], [101, 'Show text'], [102, 'Weather'],
    [1, 'Heart rate'], [2, 'Steps'], [3, 'Calories'], [4, 'Body battery'], [5, 'Stress'],
    [6, 'Pulse ox'], [7, 'Respiration'], [8, 'Intensity min'], [9, 'Floors'], [10, 'Run dist'],
    [11, 'Bike dist']]],
  ['compS', 'S field', [[-1, 'Default (steps)'], [-2, 'None'], [100, 'Persian solar'],
    [102, 'Weather'], [1, 'Heart rate'], [2, 'Steps'], [3, 'Calories'], [4, 'Body battery'],
    [5, 'Stress'], [6, 'Pulse ox'], [7, 'Respiration'], [8, 'Intensity min'], [9, 'Floors'],
    [10, 'Run dist'], [11, 'Bike dist']]],
  ['compW', 'W field', [[-1, 'Default (weather)'], [-2, 'None'], [104, 'Steps + HR'],
    [2, 'Steps'], [4, 'Body battery'], [19, 'Battery']]],
  ['compE', 'E field', [[-1, 'Default (time)'], [-2, 'None'], [100, 'Persian solar'],
    [103, 'Date + weekday'], [16, 'Date'], [1, 'Heart rate'], [19, 'Battery']]],
  ['compNE', 'NE field', [[-1, 'Default (intensity)'], [-2, 'None'], [8, 'Intensity min'],
    [3, 'Calories'], [4, 'Body battery']]],
  ['compSE', 'SE field', [[-1, 'Default (floors)'], [-2, 'None'], [9, 'Floors'],
    [12, 'Altitude'], [13, 'Pressure']]],
  ['compNW', 'NW field', [[-1, 'Default (sunset)'], [-2, 'None'], [15, 'Sunset'],
    [14, 'Sunrise'], [16, 'Date'], [17, 'Weekday'], [18, 'Calendar'], [19, 'Battery']]],
];

var TOGGLES = [
  ['metalHands', 'Metal hands'],
  ['nsMarkers', 'N/S markers'],
  ['radialGradient', 'Radial gradient'],
  ['secTickClear', 'Ticks outside arcs'],
  ['secTickAod', 'Ticks in low power'],
  ['skipLabels', 'Skip W/E labels'],
  ['smallValuesN', 'Small value: N'],
  ['smallValuesS', 'Small value: S'],
  ['smallValuesE', 'Small value: E'],
  ['smallValuesW', 'Small value: W'],
];

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// applyProperties() ports unchanged from the .mc, so the panel just writes the same
// properties Garmin Connect would and re-reads them.
function applyAndRender() {
  view.applyProperties();
  render();
}

function buildSettings(root) {
  SETTINGS.forEach(function (s) {
    var key = s[0], label = s[1], opts = s[2];
    var row = el('label', 'row');
    row.appendChild(el('span', 'lbl', label));
    var sel = el('select');
    opts.forEach(function (o) {
      var opt = el('option', null, o[1]);
      opt.value = String(o[0]);
      sel.appendChild(opt);
    });
    sel.value = String(state.properties[key]);
    sel.addEventListener('change', function () {
      state.properties[key] = parseInt(sel.value, 10);
      applyAndRender();
    });
    row.appendChild(sel);
    root.appendChild(row);
  });

  var textRow = el('label', 'row');
  textRow.appendChild(el('span', 'lbl', 'Custom text'));
  var textIn = el('input');
  textIn.type = 'text';
  textIn.placeholder = 'shown by N = Show text';
  textIn.addEventListener('input', function () {
    state.properties.text = textIn.value;
    applyAndRender();
  });
  textRow.appendChild(textIn);
  root.appendChild(textRow);

  TOGGLES.forEach(function (t) {
    var row = el('label', 'row');
    row.appendChild(el('span', 'lbl', t[1]));
    var cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!state.properties[t[0]];
    cb.addEventListener('change', function () {
      state.properties[t[0]] = cb.checked;
      applyAndRender();
    });
    row.appendChild(cb);
    root.appendChild(row);
  });
}

// --- mock controls --------------------------------------------------------------------

var PLACES = [
  ['Gothenburg', 57.6114, 11.7858, 7200],
  ['Sydney', -33.8688, 151.2093, 36000],
  ['Tehran', 35.6892, 51.3890, 12600],
  ['Reykjavik', 64.1466, -21.9426, 0],
  ['New York', 40.7128, -74.0060, -14400],
  ['Singapore', 1.3521, 103.8198, 28800],
];

var CONDITIONS = [[0, 'Clear'], [20, 'Cloudy'], [3, 'Rain'], [4, 'Snow'],
  [6, 'Thunderstorms'], [8, 'Fog'], [27, 'Chance of showers']];

var timeOffsetHours = 0;
var liveClock = true;

function refreshClock() {
  if (liveClock) {
    state.nowSec = null;
  } else {
    state.nowSec = Math.floor(Date.now() / 1000) + timeOffsetHours * 3600;
  }
}

function buildMocks(root) {
  // Time scrubber: +/-30 days covers a full synodic month, so the phase, the tilt, and the
  // rise/set arc can all be walked through. The .mc caches these hourly; the port does not,
  // so they move smoothly here.
  var timeRow = el('div', 'row');
  timeRow.appendChild(el('span', 'lbl', 'Time'));
  var live = el('input');
  live.type = 'checkbox';
  live.checked = true;
  var slider = el('input');
  slider.type = 'range';
  slider.min = '-720';
  slider.max = '720';
  slider.step = '1';
  slider.value = '0';
  slider.disabled = true;
  var readout = el('span', 'val', 'live');
  function syncTime() {
    timeOffsetHours = parseInt(slider.value, 10);
    liveClock = live.checked;
    slider.disabled = liveClock;
    refreshClock();
    readout.textContent = liveClock ? 'live'
      : (timeOffsetHours >= 0 ? '+' : '') + (timeOffsetHours / 24).toFixed(1) + ' d';
    render();
  }
  live.addEventListener('change', syncTime);
  slider.addEventListener('input', syncTime);
  var wrap = el('span', 'timewrap');
  wrap.appendChild(live);
  wrap.appendChild(slider);
  wrap.appendChild(readout);
  timeRow.appendChild(wrap);
  root.appendChild(timeRow);

  addSelect(root, 'Location', PLACES.map(function (p, i) { return [i, p[0]]; }), 0, function (i) {
    var p = PLACES[i];
    state.latitude = p[1];
    state.longitude = p[2];
    state.tzOffsetSec = p[3];
    view._southernKnown = false; // the .mc caches the hemisphere for the session
    render();
  });

  addSelect(root, 'Weather', CONDITIONS, 0, function (v) {
    state.weather.condition = v;
    render();
  });

  addRange(root, 'Temperature', -20, 40, state.weather.temperature, '°C', function (v) {
    state.weather.temperature = v;
    render();
  });
  addRange(root, 'Precip chance', 0, 100, state.weather.precipitationChance, '%', function (v) {
    state.weather.precipitationChance = v;
    render();
  });
  addRange(root, 'Wind speed', 0, 35, state.weather.windSpeed, ' m/s', function (v) {
    state.weather.windSpeed = v;
    render();
  });
  addRange(root, 'Wind from', 0, 359, state.weather.windBearing, '°', function (v) {
    state.weather.windBearing = v;
    render();
  });
  addRange(root, 'Heart rate', 40, 190, state.hr, ' bpm', function (v) {
    state.hr = v;
    render();
  });
  addRange(root, 'Steps', 0, 25000, state.steps, '', function (v) {
    state.steps = v;
    render();
  });

  addCheck(root, 'Always-on (AOD)', false, function (v) {
    state.sleeping = v;
    render();
  });
  addCheck(root, 'Has weather', true, function (v) {
    state.weather.hasWeather = v;
    render();
  });
  addCheck(root, 'Has GPS fix', true, function (v) {
    state.hasPosition = v;
    view._southernKnown = false;
    render();
  });
  addCheck(root, '24-hour clock', true, function (v) {
    state.is24Hour = v;
    render();
  });
}

function addSelect(root, label, opts, value, fn) {
  var row = el('label', 'row');
  row.appendChild(el('span', 'lbl', label));
  var sel = el('select');
  opts.forEach(function (o) {
    var opt = el('option', null, o[1]);
    opt.value = String(o[0]);
    sel.appendChild(opt);
  });
  sel.value = String(value);
  sel.addEventListener('change', function () { fn(parseInt(sel.value, 10)); });
  row.appendChild(sel);
  root.appendChild(row);
}

function addRange(root, label, min, max, value, unit, fn) {
  var row = el('label', 'row');
  row.appendChild(el('span', 'lbl', label));
  var wrap = el('span', 'timewrap');
  var r = el('input');
  r.type = 'range';
  r.min = String(min);
  r.max = String(max);
  r.value = String(value);
  var out = el('span', 'val', value + unit);
  r.addEventListener('input', function () {
    var v = parseFloat(r.value);
    out.textContent = v + unit;
    fn(v);
  });
  wrap.appendChild(r);
  wrap.appendChild(out);
  row.appendChild(wrap);
  root.appendChild(row);
}

function addCheck(root, label, value, fn) {
  var row = el('label', 'row');
  row.appendChild(el('span', 'lbl', label));
  var cb = el('input');
  cb.type = 'checkbox';
  cb.checked = value;
  cb.addEventListener('change', function () { fn(cb.checked); });
  row.appendChild(cb);
  root.appendChild(row);
}

// --- boot -----------------------------------------------------------------------------

onRequestUpdate(function () { /* redraw is driven by the tick + the panel */ });

buildSettings(document.getElementById('settings'));
buildMocks(document.getElementById('mocks'));

// The layout is measured off the font, so the first render must wait for the webfont --
// otherwise the fallback's metrics get measured and cached. fonts.load() rather than
// fonts.ready, which resolves before a font nothing has requested yet.
Promise.all([
  document.fonts.load('700 39px "Roboto Condensed"'),
  document.fonts.load('700 29px "Roboto Condensed"'),
]).catch(function () { /* offline: fall back to the local stack */ })
  .then(function () {
    clearFontCaches();
    refreshClock();
    render();
    setInterval(function () {
      refreshClock();
      render();
    }, 1000);
  });
