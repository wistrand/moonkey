// Mock Toybox data sources. Mirrors the shape of the real APIs closely enough that
// analog-view.js is a line-by-line transliteration of AnalogView.mc (see
// agent_docs/plan-web-port.md), including the `Toybox has :X` capability checks.
//
// Everything reads from `state`, which the settings panel and the time scrubber mutate.

import * as Astro from './astro.js';

// --- mutable state --------------------------------------------------------------------

export var state = {
  // null = follow the wall clock; a Unix-seconds number = the scrubber is driving.
  nowSec: null,
  // Minutes to add to the device clock's UTC offset. null = use the browser's zone.
  tzOffsetSec: null,

  hr: 62,
  steps: 8432,
  floors: 7,
  intensityMinutes: 90,
  bodyBattery: 71,
  stress: 24,
  calories: 1840,

  // Gothenburg, the .mc's fallback location.
  latitude: 57.6114,
  longitude: 11.7858,
  hasPosition: true,

  weather: {
    condition: 0,             // Weather.CONDITION_CLEAR
    temperature: 17,          // Celsius, as the device reports
    precipitationChance: 35,
    windSpeed: 6.0,           // m/s
    windBearing: 225,
    hasWeather: true,
  },

  is24Hour: true,
  statuteUnits: false,

  sleeping: false,            // stands in for the AOD/low-power flag

  // Seeded from resources/settings/properties.xml.
  properties: {
    accentColor: -1,
    dataColor: -1,
    moonArcColor: -1,
    moonImage: 0,
    text: '',
    skipLabels: false,
    secTickColor: -2,
    secMajorColor: -1,
    secTickClear: false,
    secTickAod: false,
    radialGradient: true,
    smallValuesN: false,
    smallValuesS: false,
    smallValuesE: false,
    smallValuesW: false,
    metalHands: false,
    nsMarkers: true,
    tz: -1,
    compSE: -1,
    compNE: -1,
    compN: -1,
    compS: -1,
    compNW: -1,
    compW: -1,
    compE: -1,
  },
};

function nowSeconds() {
  return state.nowSec !== null ? state.nowSec : Math.floor(Date.now() / 1000);
}

// The device clock's UTC offset in seconds.
function clockOffsetSec() {
  if (state.tzOffsetSec !== null) return state.tzOffsetSec;
  return -new Date(nowSeconds() * 1000).getTimezoneOffset() * 60;
}

// --- Toybox ---------------------------------------------------------------------------

// Stands in for Monkey C's `Toybox has :Weather` / `Toybox has :Position` guards. Both
// modules always exist here; the checks are kept so the port reads like the .mc.
export var Toybox = {
  has: function (name) {
    if (name === 'Weather') return state.weather.hasWeather;
    return true;
  },
};

// --- Lang -----------------------------------------------------------------------------

export var Lang = {
  // Lang.format("$1$:$2$", [a, b])
  format: function (fmt, args) {
    return fmt.replace(/\$(\d+)\$/g, function (_, i) { return args[i - 1]; });
  },
};

// Monkey C's Number.format("%02d") / ("%d") on the values this port passes around.
export function fmt(value, spec) {
  if (spec === '%d') return String(Math.trunc(value));
  var m = /^%0(\d)d$/.exec(spec);
  if (m) return String(Math.trunc(value)).padStart(+m[1], '0');
  if (spec === '%X') return (value >>> 0).toString(16).toUpperCase();
  return String(value);
}

// --- Time / Gregorian -----------------------------------------------------------------

export class Moment {
  constructor(seconds) { this._s = seconds; }
  value() { return this._s; }
}

export var Time = {
  now: function () { return new Moment(nowSeconds()); },
  Moment: Moment,
  FORMAT_SHORT: 0,
  FORMAT_MEDIUM: 1,
};

var MONTHS_MEDIUM = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function infoAtOffset(moment, offsetSec, format) {
  // Shift into the target zone, then read the fields as if UTC.
  var d = new Date((moment.value() + offsetSec) * 1000);
  return {
    year: d.getUTCFullYear(),
    // FORMAT_SHORT gives a Number, FORMAT_MEDIUM a short name -- as on the device, which is
    // why dateText() can concatenate info.month directly.
    month: format === Time.FORMAT_MEDIUM ? MONTHS_MEDIUM[d.getUTCMonth()] : d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    min: d.getUTCMinutes(),
    sec: d.getUTCSeconds(),
  };
}

export var Gregorian = {
  // Local time in the device clock's zone.
  info: function (moment, format) {
    return infoAtOffset(moment, clockOffsetSec(), format);
  },
  // The .mc passes a Moment already shifted by the target offset and reads it as UTC.
  utcInfo: function (moment, format) {
    return infoAtOffset(moment, 0, format);
  },
};

// --- System ---------------------------------------------------------------------------

export var System = {
  UNIT_METRIC: 0,
  UNIT_STATUTE: 1,

  getTimer: function () { return Math.floor(performance.now()); },

  getClockTime: function () {
    var i = infoAtOffset(new Moment(nowSeconds()), clockOffsetSec(), Time.FORMAT_SHORT);
    return {
      hour: i.hour, min: i.min, sec: i.sec,
      timeZoneOffset: clockOffsetSec(),
    };
  },

  getDeviceSettings: function () {
    return {
      is24Hour: state.is24Hour,
      temperatureUnits: state.statuteUnits ? System.UNIT_STATUTE : System.UNIT_METRIC,
    };
  },

  println: function (s) { console.log(s); },
};

// --- Position -------------------------------------------------------------------------

export class Location {
  constructor(opts) {
    this._lat = opts.latitude;
    this._lon = opts.longitude;
  }
  toRadians() { return [this._lat * Math.PI / 180, this._lon * Math.PI / 180]; }
  toDegrees() { return [this._lat, this._lon]; }
}

export var Position = {
  Location: Location,
  getInfo: function () {
    return {
      position: state.hasPosition
        ? new Location({ latitude: state.latitude, longitude: state.longitude })
        : null,
    };
  },
};

// --- Activity / ActivityMonitor -------------------------------------------------------

export var Activity = {
  getActivityInfo: function () {
    return { currentHeartRate: state.hr };
  },
};

export var ActivityMonitor = {
  INVALID_HR_SAMPLE: 255,
  getInfo: function () {
    return {
      steps: state.steps,
      floorsClimbed: state.floors,
      activeMinutesWeek: { total: state.intensityMinutes },
    };
  },
  getHeartRateHistory: function () {
    var done = false;
    return {
      next: function () {
        if (done) return null;
        done = true;
        return { heartRate: state.hr };
      },
    };
  },
};

// --- Weather --------------------------------------------------------------------------

// Weather.CONDITION_* -- the codes weatherCategory() buckets. Values match the SDK.
export var Weather = {
  CONDITION_CLEAR: 0,
  CONDITION_PARTLY_CLOUDY: 1,
  CONDITION_MOSTLY_CLOUDY: 2,
  CONDITION_RAIN: 3,
  CONDITION_SNOW: 4,
  CONDITION_WINDY: 5,
  CONDITION_THUNDERSTORMS: 6,
  CONDITION_WINTRY_MIX: 7,
  CONDITION_FOG: 8,
  CONDITION_HAZY: 9,
  CONDITION_HAIL: 10,
  CONDITION_SCATTERED_SHOWERS: 11,
  CONDITION_SCATTERED_THUNDERSTORMS: 12,
  CONDITION_UNKNOWN_PRECIPITATION: 13,
  CONDITION_LIGHT_RAIN: 14,
  CONDITION_HEAVY_RAIN: 15,
  CONDITION_LIGHT_SNOW: 16,
  CONDITION_HEAVY_SNOW: 17,
  CONDITION_LIGHT_RAIN_SNOW: 18,
  CONDITION_HEAVY_RAIN_SNOW: 19,
  CONDITION_CLOUDY: 20,
  CONDITION_RAIN_SNOW: 21,
  CONDITION_PARTLY_CLEAR: 22,
  CONDITION_MOSTLY_CLEAR: 23,
  CONDITION_LIGHT_SHOWERS: 24,
  CONDITION_SHOWERS: 25,
  CONDITION_HEAVY_SHOWERS: 26,
  CONDITION_CHANCE_OF_SHOWERS: 27,
  CONDITION_CHANCE_OF_THUNDERSTORMS: 28,
  CONDITION_MIST: 29,
  CONDITION_DUST: 30,
  CONDITION_DRIZZLE: 31,
  CONDITION_TORNADO: 32,
  CONDITION_SMOKE: 33,
  CONDITION_ICE: 34,
  CONDITION_SAND: 35,
  CONDITION_SQUALL: 36,
  CONDITION_SANDSTORM: 37,
  CONDITION_VOLCANIC_ASH: 38,
  CONDITION_HAZE: 39,
  CONDITION_FAIR: 40,
  CONDITION_HURRICANE: 41,
  CONDITION_TROPICAL_STORM: 42,
  CONDITION_CHANCE_OF_SNOW: 43,
  CONDITION_CHANCE_OF_RAIN_SNOW: 44,
  CONDITION_CLOUDY_CHANCE_OF_RAIN: 45,
  CONDITION_CLOUDY_CHANCE_OF_SNOW: 46,
  CONDITION_CLOUDY_CHANCE_OF_RAIN_SNOW: 47,
  CONDITION_FLURRIES: 48,
  CONDITION_FREEZING_RAIN: 49,
  CONDITION_SLEET: 50,
  CONDITION_ICE_SNOW: 51,
  CONDITION_THIN_CLOUDS: 52,
  CONDITION_UNKNOWN: 53,

  getCurrentConditions: function () {
    if (!state.weather.hasWeather) return null;
    var w = state.weather;
    return {
      condition: w.condition,
      temperature: w.temperature,
      precipitationChance: w.precipitationChance,
      windSpeed: w.windSpeed,
      windBearing: w.windBearing,
      observationLocationPosition: state.hasPosition
        ? new Location({ latitude: state.latitude, longitude: state.longitude })
        : null,
    };
  },

  // On the device these come from Garmin. Here they come from the ported solve, seeded at
  // today's local noon so they are today's events regardless of the time of day (Newton
  // finds the *nearest* transit, which flips past local midnight).
  getSunrise: function (location, moment) { return sunEvent(location, moment, 0); },
  getSunset: function (location, moment) { return sunEvent(location, moment, 1); },
};

function sunEvent(location, moment, which) {
  if (location === null) return null;
  var ll = location.toRadians();
  var tzo = clockOffsetSec();
  var rs = Astro.sunRiseSet(
    Astro.localNoonDd(moment.value(), tzo), ll[0], ll[1] * 180 / Math.PI);
  if (rs[2] !== 0) return null;   // midnight sun / polar night -> no event, as on-device
  return new Moment(Math.round(rs[which]));
}

// --- Application.Properties -----------------------------------------------------------

export var Application = {
  Properties: {
    getValue: function (key) {
      var v = state.properties[key];
      return v === undefined ? null : v;
    },
    setValue: function (key, v) { state.properties[key] = v; },
  },
};

// --- WatchUi / Rez --------------------------------------------------------------------

var _updateHook = null;
export function onRequestUpdate(fn) { _updateHook = fn; }

export var WatchUi = {
  requestUpdate: function () { if (_updateHook) _updateHook(); },
  loadResource: function (id) { return id; },
};

// Rez.Drawables -- the moon/animal bitmaps, copied into docs/live (GitHub Pages publishes
// only docs/, so ../resources/ does not resolve).
export var Rez = {
  Drawables: {
    Moon: 'moon.png',
    Cat: 'cat.png',
    Fox: 'fox.png',
    Polarbear: 'polarbear.png',
    Seal: 'seal.png',
  },
};

// --- Complications --------------------------------------------------------------------

export class ComplicationId {
  constructor(type) { this._type = type; }
  getType() { return this._type; }
  equals(other) { return other !== null && other.getType() === this._type; }
}

export var Complications = {
  Id: ComplicationId,

  COMPLICATION_TYPE_HEART_RATE: 1,
  COMPLICATION_TYPE_STEPS: 2,
  COMPLICATION_TYPE_CALORIES: 3,
  COMPLICATION_TYPE_BODY_BATTERY: 4,
  COMPLICATION_TYPE_STRESS: 5,
  COMPLICATION_TYPE_PULSE_OX: 6,
  COMPLICATION_TYPE_RESPIRATION_RATE: 7,
  COMPLICATION_TYPE_INTENSITY_MINUTES: 8,
  COMPLICATION_TYPE_FLOORS_CLIMBED: 9,
  COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE: 10,
  COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE: 11,
  COMPLICATION_TYPE_ALTITUDE: 12,
  COMPLICATION_TYPE_SEA_LEVEL_PRESSURE: 13,
  COMPLICATION_TYPE_SUNRISE: 14,
  COMPLICATION_TYPE_SUNSET: 15,
  COMPLICATION_TYPE_DATE: 16,
  COMPLICATION_TYPE_WEEKDAY_MONTHDAY: 17,
  COMPLICATION_TYPE_CALENDAR_EVENTS: 18,
  COMPLICATION_TYPE_BATTERY: 19,

  // Values for the types slotValue() does not read straight from the device API.
  getComplication: function (id) {
    var C = Complications;
    var v = {
      [C.COMPLICATION_TYPE_CALORIES]: state.calories,
      [C.COMPLICATION_TYPE_BODY_BATTERY]: state.bodyBattery,
      [C.COMPLICATION_TYPE_STRESS]: state.stress,
      [C.COMPLICATION_TYPE_PULSE_OX]: 97,
      [C.COMPLICATION_TYPE_RESPIRATION_RATE]: 14,
      [C.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE]: 24.6,
      [C.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE]: 61.2,
      [C.COMPLICATION_TYPE_ALTITUDE]: 12,
      [C.COMPLICATION_TYPE_SEA_LEVEL_PRESSURE]: 1013,
      [C.COMPLICATION_TYPE_BATTERY]: 84,
      [C.COMPLICATION_TYPE_CALENDAR_EVENTS]: 2,
      [C.COMPLICATION_TYPE_WEEKDAY_MONTHDAY]: '',
    }[id.getType()];
    return { value: v === undefined ? null : v };
  },

  // The port redraws every frame from live state, so the subscription plumbing that keeps
  // _compVal fresh on the watch is inert here. Kept so applyProperties/subscribeComps
  // transliterate unchanged.
  registerComplicationChangeCallback: function () {},
  subscribeToUpdates: function () {},
  unsubscribeFromAllUpdates: function () {},
};
