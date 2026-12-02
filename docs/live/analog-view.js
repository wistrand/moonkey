// Transliteration of source/AnalogView.mc. Function names, order, and structure follow the
// .mc deliberately so the two can be diffed when the watchface changes (see
// agent_docs/plan-web-port.md).
//
// WHAT IS DROPPED (all of it device-only; SVG is retained-mode and there is no 128 KB heap):
//  - the cadence-based sleep recovery (SILENCE_MS/CONFIRM_MS/RECOVER_MS): _isSleeping is
//    just a checkbox here.
//  - _radBuf/_radKey/renderRadialCache: the radial labels, gradient arcs, and second ticks
//    draw straight to the dc, in the same z-order the cached buffer had.
//  - _moonBuf/bakeMoon/_moonBucket/_deferBake: replaced by dc.drawMoonDisc.
//  - the hourly _mrsBucket: rise/set and elongation recompute per frame, so the moon tilt
//    moves smoothly under the time scrubber instead of stepping hourly.
//  - the Complications subscription cache (_compVal is read live each frame).
//
// PORT NOTE: Monkey C truncates on integer operands. Divisions that decide an index or a
// loop count are wrapped in Math.trunc; the ones left alone are sub-pixel cosmetics.

import { Graphics } from './dc.js';
import * as Astro from './astro.js';
import * as Cal from './cal.js';
import {
  Toybox, Lang, fmt, Time, Gregorian, System, Position, Activity, ActivityMonitor,
  Weather, Application, WatchUi, Rez, Complications, state,
} from './mock.js';

var DAYLIGHT_COLOR = 0xffaa00; // default amber accent
var CONTENT_SHRINK = 0.94;     // content radius fraction when secTickClear puts the ticks outside the arcs

// SW radial timezone tables, indexed by the `tz` app-setting (value == index).
var TZ_OFFSET = [0.0, 0.0, 1.0, 3.5, 4.0, 5.5, 9.0, 10.0, -5.0, -8.0,
  -6.0, -3.0, 3.0, 8.0, 7.0, 12.0, -10.0,
  -11.0, -9.0, -7.0, -4.0, -1.0, 2.0, 5.0, 6.0, 9.5, 11.0,
  1.0, -5.0, -6.0, -7.0, -8.0];
var TZ_LABEL = ['UTC', 'LON', 'STO', 'TEH', 'DXB', 'IND', 'TYO', 'SYD', 'NYC', 'LAX',
  'CHI', 'SAO', 'MOW', 'SHA', 'BKK', 'AKL', 'HNL',
  'PPG', 'ANC', 'DEN', 'HFX', 'AZO', 'ATH', 'KHI', 'DAC', 'ADL', 'NOU',
  'CET', 'EST', 'CST', 'MST', 'PST'];
// DST rule per zone: 0 none, 1 EU, 2 US, 3 AU, 4 NZ.
var TZ_DST = [0, 1, 1, 0, 0, 0, 0, 3, 2, 2,
  2, 0, 0, 0, 0, 4, 0,
  0, 2, 2, 2, 1, 1, 0, 0, 3, 0,
  1, 2, 2, 2, 2];

var SLOT_SE = 0; // height
var SLOT_NE = 1; // energy
var SLOT_N = 2;  // body/movement (up)
var SLOT_S = 3;  // body/movement (down)
var SLOT_NW = 4; // time/position
var SLOT_W = 5;  // left field: weather composite by default, else a complication
var SLOT_E = 6;  // right field: date+time composite by default, else a complication
var SLOT_COUNT = 7;

// Special-mode sentinel codes (compX setting values > 19).
var MODE_PERSIAN = 100;
var MODE_TEXT = 101;
var MODE_WEATHER = 102;
var MODE_DATEWD = 103;
var MODE_STEPSHR = 104;

var RING_R_FRAC = 0.27;
var REF_RADIUS = 195.0;
var REF_XTINY = 29.0;
var REF_TINY = 39.0;
var MOON_TILT_OFFSET = 0.0;

var FACES = ['RobotoCondensedBold', 'RobotoCondensedRegular', 'RobotoCondensed',
  'Swiss721Bold', 'Swiss721Regular', 'RobotoRegular'];

export class AnalogView {
  constructor() {
    this._accentColor = DAYLIGHT_COLOR;
    this._configTried = false;
    this._tzStyle = 0;
    this._swOff = false;
    this._compId = new Array(SLOT_COUNT).fill(null);
    this._compVal = ['', '', '', '', '', '', ''];
    this._compOff = [false, false, false, false, false, false, false];
    this._compCbRegistered = false;
    this._dataColor = 0xaaaaaa;
    this._moonArcColor = 0xaaaaaa;
    this._moonArcHidden = false;
    this._moonImage = 0;
    this._ePersian = false;
    this._eDateWeekday = false;
    this._sPersian = false;
    this._nText = false;
    this._text = '';
    this._compWeather = [false, false, false, false, false, false, false];
    this._skipLabels = false;
    this._wStepsHr = false;
    this._secTickColor = 0x777777;
    this._secTickHidden = false;
    this._secMajorColor = 0x777777;
    this._secMajorHidden = false;
    this._secTickAod = false;
    this._secTickClear = false;
    this._contentScale = 1.0;
    this._secMinor = null;
    this._secMajor = null;
    this._gradientOn = true;
    this._smallValuesN = false;
    this._smallValuesS = false;
    this._smallValuesE = false;
    this._smallValuesW = false;
    this._metalHands = false;
    this._nsMarkers = true;
    this._isSleeping = false;
    this._vectorFont = null;
    this._labelFont = null;
    this._valueFont = null;
    this._xtinyFont = null;
    this._vectorFontTried = false;
    this._mrsRise = 0.0;
    this._mrsSet = 0.0;
    this._mrsState = 3;
    this._moonElongRad = 0.0;
    this._southern = false;
    this._southernKnown = false;
    this._heartHx = null;
    this._heartHy = null;
    this._tickSin = null;
    this._tickCos = null;
    this._gradArcs = null;
    this._gradCx = 0;
    this._gradCy = 0;
    this._gradR = 0;
  }

  // Redraw the whole face.
  onUpdate(dc) {
    // The .mc infers power mode from onUpdate cadence because there is no API to query it.
    // Here it is just a flag the settings panel sets.
    this._isSleeping = state.sleeping;

    var width = dc.getWidth();
    var height = dc.getHeight();
    var cx = Math.trunc(width / 2);
    var cy = Math.trunc(height / 2);
    var fullR = Math.trunc((width < height ? width : height) / 2);

    // Clear background.
    dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_BLACK);
    dc.clear();

    this.ensureConfig(); // first: it sets _contentScale, which sizes the fonts
    this.ensureVectorFont(dc);
    // Content radius; only the second-tick track uses the full dial (fullR).
    var radius = (this._contentScale < 1.0) ? Math.trunc(fullR * this._contentScale) : fullR;
    // Moon first: its bitmap's black corners would otherwise clip the day/night arc.
    if (!this._isSleeping) {
      this.drawMoon(dc, cx, cy, Math.trunc(radius * 0.20), this.moonPhase());
      this.drawMoonArc(dc, cx, cy, radius);
    }
    this.drawDayNightArc(dc, cx, cy, radius);
    this.drawDataFields(dc, cx, cy, radius);
    this.drawRadialFields(dc, cx, cy, radius, fullR);

    var clock = System.getClockTime();
    var hour = clock.hour % 12;
    var minute = clock.min;
    var second = clock.sec;

    var twoPi = Math.PI * 2.0;
    var hourAngle = (hour + minute / 60.0 + second / 3600.0) / 12.0 * twoPi;
    var minuteAngle = (minute + second / 60.0) / 60.0 * twoPi;

    var innerR = radius * (RING_R_FRAC + 0.06);

    this.drawHourHand(dc, cx, cy, hourAngle, innerR, radius * 0.50, 9, this._accentColor);
    this.drawMinuteHand(dc, cx, cy, minuteAngle, innerR, radius * 0.80, 7, this._accentColor);

    if (!this._isSleeping) {
      this.drawSecondHand(dc, cx, cy, second / 60.0 * twoPi, innerR, radius * 0.96);
    }

    if (!this._isSleeping) {
      var rc = radius * 0.38;
      this.drawHandCut(dc, cx, cy, hourAngle, rc, 6.0);
      this.drawHandCut(dc, cx, cy, minuteAngle, rc, 5.0);
    }
  }

  drawHandCut(dc, cx, cy, angle, rc, halfWidth) {
    var sin = Math.sin(angle);
    var cos = Math.cos(angle);
    var dx = sin;
    var dy = -cos;
    var px = cos;
    var py = sin;
    var mx = cx + rc * dx;
    var my = cy + rc * dy;
    dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
    dc.setPenWidth(1);
    dc.drawLine(mx - halfWidth * px, my - halfWidth * py, mx + halfWidth * px, my + halfWidth * py);
  }

  // Fraction through the synodic month: 0 = new, 0.5 = full, ~1 = new again.
  moonPhase() {
    var newMoon = 947182440;  // 2000-01-06 18:14 UTC
    var synodic = 2551443;    // 29.53059 days
    var into = (Time.now().value() - newMoon) % synodic;
    if (into < 0) {
      into += synodic;
    }
    return into / synodic;
  }

  // The .mc bakes the phase shading and the sky rotation into a buffer once an hour and
  // blits it. Here it is one call: an <image>, a blurred terminator path, and a rotate.
  drawMoon(dc, cx, cy, r, phase) {
    var rid = Rez.Drawables.Moon;
    if (this._moonImage === 1) {
      rid = Rez.Drawables.Cat;
    } else if (this._moonImage === 2) {
      rid = Rez.Drawables.Fox;
    } else if (this._moonImage === 3) {
      rid = Rez.Drawables.Polarbear;
    } else if (this._moonImage === 4) {
      rid = Rez.Drawables.Seal;
    }
    // From bakeMoon: the image's lit side is a fixed +/-90 deg baseline (left waning, right
    // waxing), so rotate it onto the true bright-limb angle. AffineTransform.rotate and SVG
    // rotate() are both clockwise in y-down, so this expression carries over unchanged.
    // A null tilt (no location) leaves the upright textbook phase.
    var waxing = phase < 0.5;
    var braw = this.moonTilt();
    var tilt = (braw === null)
      ? MOON_TILT_OFFSET
      : (waxing ? -Math.PI / 2.0 : Math.PI / 2.0) - braw + MOON_TILT_OFFSET;
    dc.drawMoonDisc(cx, cy, r, phase, tilt, rid);
  }

  // Sky inclination of the moon (radians); null with no fix.
  moonTilt() {
    var loc = this.observerLoc();
    if (loc === null) {
      return null;
    }
    var ll = loc.toRadians();
    var rad = Math.PI / 180.0;
    var dd = Astro.daysSinceJ2000(Time.now().value());
    var ecl = (23.4393 - 3.563e-7 * dd) * rad;
    return Astro.brightLimbTilt(dd, ecl, ll[0], ll[1] / rad);
  }

  moonRiseSet() {
    var loc = this.observerLoc();
    if (loc === null) {
      return [0.0, 0.0, 3, 0.0];
    }
    var ll = loc.toRadians();
    var rad = Math.PI / 180.0;
    return Astro.moonRiseSet(Astro.daysSinceJ2000(Time.now().value()),
      ll[0], ll[1] / rad, System.getClockTime().timeZoneOffset);
  }

  // The .mc caches this per hour bucket. Recomputed every frame here: cheap in JS, and the
  // scrubber wants the moon to move smoothly rather than step on the hour.
  ensureMrs() {
    var rs = this.moonRiseSet();
    this._mrsRise = rs[0];
    this._mrsSet = rs[1];
    this._mrsState = rs[2];
    var rad = Math.PI / 180.0;
    var dd = Astro.daysSinceJ2000(Time.now().value());
    var ecl = (23.4393 - 3.563e-7 * dd) * rad;
    var e = Astro.moonRaDec(dd, ecl)[0] - Astro.sunRaDec(dd, ecl)[0];
    while (e > Math.PI) { e -= 2.0 * Math.PI; }
    while (e <= -Math.PI) { e += 2.0 * Math.PI; }
    this._moonElongRad = e;
  }

  drawMoonArc(dc, cx, cy, radius) {
    if (this._moonArcHidden) {
      return;
    }
    this.ensureMrs();
    if (this._mrsState === 3 || this._mrsState === 2) {
      return;
    }
    var ar = Math.trunc(radius * 0.22);
    dc.setPenWidth(3);
    dc.setColor(this._moonArcColor, Graphics.COLOR_TRANSPARENT);
    if (this._mrsState === 1) {
      dc.drawArc(cx, cy, ar, Graphics.ARC_CLOCKWISE, 0, 360);
    } else {
      dc.drawArc(cx, cy, ar, Graphics.ARC_CLOCKWISE,
        this.hourToArcDegrees(this._mrsRise), this.hourToArcDegrees(this._mrsSet));
    }
  }

  // 48 short minor ticks + 12 longer U marks at the 5-min positions, near the edge.
  buildSecTicks(cx, cy, radius) {
    var clear = this._contentScale < 1.0;
    var rEdge = clear ? radius - 1.0 : radius * 0.97;
    var minorLen = radius * 0.03;
    var majorLen = radius * (clear ? 0.06 : 0.08);
    var w = Math.trunc(radius * 0.022);
    var minor = new Array(48);
    var major = new Array(12);
    var mi = 0;
    for (var s = 0; s < 60; s++) {
      var aDeg = s * 6;
      var a = aDeg / 180.0 * Math.PI;
      var sn = Math.sin(a);
      var cs = Math.cos(a);
      if (s % 5 === 0) {
        var ct = rEdge - majorLen + w;
        var ccx = Math.trunc(cx + ct * sn);
        var ccy = Math.trunc(cy - ct * cs);
        var outward = 90 - aDeg;
        var e1x = ccx + w * cs; var e1y = ccy + w * sn;
        var e2x = ccx - w * cs; var e2y = ccy - w * sn;
        var legLen = majorLen - w;
        major[Math.trunc(s / 5)] = [ccx, ccy, w, outward + 90, outward + 270,
          Math.trunc(e1x), Math.trunc(e1y),
          Math.trunc(e1x + legLen * sn), Math.trunc(e1y - legLen * cs),
          Math.trunc(e2x), Math.trunc(e2y),
          Math.trunc(e2x + legLen * sn), Math.trunc(e2y - legLen * cs)];
      } else {
        var inr = rEdge - minorLen;
        minor[mi] = [Math.trunc(cx + rEdge * sn), Math.trunc(cy - rEdge * cs),
          Math.trunc(cx + inr * sn), Math.trunc(cy - inr * cs)];
        mi++;
      }
    }
    this._secMinor = minor;
    this._secMajor = major;
  }

  drawSecTicks(dc, cx, cy, radius) {
    if (this._secMinor === null) {
      this.buildSecTicks(cx, cy, radius);
    }
    var minor = this._secMinor;
    var major = this._secMajor;
    dc.setPenWidth(2);
    if (!this._secTickHidden) {
      dc.setColor(this._secTickColor, Graphics.COLOR_TRANSPARENT);
      for (var i = 0; i < minor.length; i++) {
        var m = minor[i];
        dc.drawLine(m[0], m[1], m[2], m[3]);
      }
    }
    if (this._secMajorHidden) {
      return;
    }
    dc.setColor(this._secMajorColor, Graphics.COLOR_TRANSPARENT);
    for (var j = 0; j < major.length; j++) {
      var u = major[j];
      dc.drawArc(u[0], u[1], u[2], Graphics.ARC_COUNTER_CLOCKWISE, u[3], u[4]);
      dc.drawLine(u[5], u[6], u[7], u[8]);
      dc.drawLine(u[9], u[10], u[11], u[12]);
    }
  }

  // Sizes are a fraction of the dial radius, calibrated to MARQ 2 (REF_*), so text keeps
  // the same proportion regardless of the device's own bitmap-font sizes.
  ensureVectorFont(dc) {
    if (this._vectorFontTried) {
      return;
    }
    this._vectorFontTried = true;
    var w = dc.getWidth();
    var h = dc.getHeight();
    var radius = Math.trunc((w < h ? w : h) / 2);
    var scale = radius * this._contentScale / REF_RADIUS;
    var xtinyPx = Math.trunc(REF_XTINY * scale);
    var tinyPx = Math.trunc(REF_TINY * scale);
    this._vectorFont = Graphics.getVectorFont({ face: FACES, size: Math.trunc(xtinyPx * 1.15) });
    this._labelFont = Graphics.getVectorFont({ face: FACES, size: Math.trunc(xtinyPx * 0.8) });
    this._xtinyFont = Graphics.getVectorFont({ face: FACES, size: xtinyPx });
    this._valueFont = Graphics.getVectorFont({ face: FACES, size: tinyPx });
  }

  ensureConfig() {
    if (this._configTried) {
      return;
    }
    this._configTried = true;
    this.applyProperties();
  }

  setCompDefaults() {
    this._compId[SLOT_SE] = new Complications.Id(Complications.COMPLICATION_TYPE_FLOORS_CLIMBED);
    this._compId[SLOT_NE] = new Complications.Id(Complications.COMPLICATION_TYPE_INTENSITY_MINUTES);
    this._compId[SLOT_N] = new Complications.Id(Complications.COMPLICATION_TYPE_HEART_RATE);
    this._compId[SLOT_S] = new Complications.Id(Complications.COMPLICATION_TYPE_STEPS);
    this._compId[SLOT_NW] = new Complications.Id(Complications.COMPLICATION_TYPE_SUNSET);
    this._compId[SLOT_W] = null;
    this._compId[SLOT_E] = null;
    for (var i = 0; i < SLOT_COUNT; i++) {
      this._compOff[i] = false;
    }
  }

  // Reset to code defaults, then let settings override, so a "Default" selection reverts
  // live. Sentinels: -1 = default, -2 = none/off.
  applyProperties() {
    this._accentColor = DAYLIGHT_COLOR;
    this._dataColor = 0xaaaaaa;
    this._moonArcColor = 0xaaaaaa;
    this._moonArcHidden = false;
    this._moonImage = 0;
    this._ePersian = false;
    this._eDateWeekday = false;
    this._wStepsHr = false;
    this._sPersian = false;
    this._nText = false;
    this._text = '';
    this._compWeather[SLOT_N] = false;
    this._compWeather[SLOT_S] = false;
    this._tzStyle = 0;
    this._swOff = false;
    this._skipLabels = false;
    this._secTickHidden = false;
    this._secTickColor = 0x777777;
    this._secMajorHidden = false;
    this._secMajorColor = 0x777777;
    this._secTickAod = false;
    this._secTickClear = false;
    this._gradientOn = true;
    this._smallValuesN = false;
    this._smallValuesS = false;
    this._smallValuesE = false;
    this._smallValuesW = false;
    this._metalHands = false;
    this._nsMarkers = true;
    this.setCompDefaults();

    var ac = Application.Properties.getValue('accentColor');
    if (ac !== null && ac !== -1) {
      this._accentColor = ac;
    }
    var dcol = Application.Properties.getValue('dataColor');
    if (dcol !== null && dcol !== -1) {
      this._dataColor = dcol;
    }
    var mac = Application.Properties.getValue('moonArcColor');
    if (mac !== null) {
      if (mac === -2) {
        this._moonArcHidden = true;
      } else if (mac !== -1) {
        this._moonArcColor = mac;
      }
    }
    var mi = Application.Properties.getValue('moonImage');
    if (mi !== null && mi >= 0 && mi <= 4) {
      this._moonImage = mi;
    }
    var tz = Application.Properties.getValue('tz');
    if (tz !== null) {
      this._swOff = (tz === -2);
      if (tz !== -1 && tz !== -2) {
        this._tzStyle = tz;
      }
    }
    var tx = Application.Properties.getValue('text');
    if (tx !== null) {
      this._text = tx;
    }
    var sl = Application.Properties.getValue('skipLabels');
    if (sl !== null) {
      this._skipLabels = sl;
    }
    var stc = Application.Properties.getValue('secTickColor');
    if (stc !== null) {
      if (stc === -2) {
        this._secTickHidden = true;
      } else if (stc !== -1) {
        this._secTickColor = stc;
      }
    }
    var smc = Application.Properties.getValue('secMajorColor');
    var smv = (smc !== null && smc !== undefined) ? smc : -1;
    if (smv === -2) {
      this._secMajorHidden = true;
    } else if (smv === -1) { // follow the 1-second ticks
      this._secMajorHidden = this._secTickHidden;
      this._secMajorColor = this._secTickColor;
    } else {
      this._secMajorColor = smv;
    }
    var sta = Application.Properties.getValue('secTickAod');
    if (sta !== null && sta !== undefined) { this._secTickAod = sta; }
    var sti = Application.Properties.getValue('secTickClear');
    if (sti !== null) { this._secTickClear = sti; }
    var rg = Application.Properties.getValue('radialGradient');
    if (rg !== null) {
      this._gradientOn = rg;
    }
    var svN = Application.Properties.getValue('smallValuesN');
    if (svN !== null) { this._smallValuesN = svN; }
    var svS = Application.Properties.getValue('smallValuesS');
    if (svS !== null) { this._smallValuesS = svS; }
    var svE = Application.Properties.getValue('smallValuesE');
    if (svE !== null) { this._smallValuesE = svE; }
    var svW = Application.Properties.getValue('smallValuesW');
    if (svW !== null) { this._smallValuesW = svW; }
    var mh = Application.Properties.getValue('metalHands');
    if (mh !== null) { this._metalHands = mh; }
    var scl = (this._secTickClear && !(this._secTickHidden && this._secMajorHidden)) ? CONTENT_SHRINK : 1.0;
    if (scl !== this._contentScale) {
      this._contentScale = scl;
      this._vectorFontTried = false;
      this._gradArcs = null;
      this._secMinor = null;
      this._secMajor = null;
    }
    var nsm = Application.Properties.getValue('nsMarkers');
    if (nsm !== null) { this._nsMarkers = nsm; }

    this.applyCompProp(SLOT_SE, 'compSE');
    this.applyCompProp(SLOT_NE, 'compNE');
    this.applyCompProp(SLOT_N, 'compN');
    var cn = Application.Properties.getValue('compN');
    this._nText = (cn !== null && cn === MODE_TEXT);
    this._compWeather[SLOT_N] = (cn !== null && cn === MODE_WEATHER);
    this.applyCompProp(SLOT_S, 'compS');
    var cs = Application.Properties.getValue('compS');
    this._compWeather[SLOT_S] = (cs !== null && cs === MODE_WEATHER);
    this._sPersian = (cs !== null && cs === MODE_PERSIAN);
    this.applyCompProp(SLOT_NW, 'compNW');
    this.applyCompProp(SLOT_W, 'compW');
    var cw = Application.Properties.getValue('compW');
    this._wStepsHr = (cw !== null && cw === MODE_STEPSHR);
    this.applyCompProp(SLOT_E, 'compE');
    var ce = Application.Properties.getValue('compE');
    this._ePersian = (ce !== null && ce === MODE_PERSIAN);
    this._eDateWeekday = (ce !== null && ce === MODE_DATEWD);

    this.subscribeComps();
    WatchUi.requestUpdate();
  }

  applyCompProp(slot, key) {
    var v = Application.Properties.getValue(key);
    var code = (v !== null) ? v : -1;
    this._compOff[slot] = (code === -2);
    if (code > 0) {
      var t = this.compTypeFromCode(code);
      if (t !== null) {
        this._compId[slot] = new Complications.Id(t);
      }
    }
  }

  compTypeFromCode(code) {
    var C = Complications;
    switch (code) {
      case 1: return C.COMPLICATION_TYPE_HEART_RATE;
      case 2: return C.COMPLICATION_TYPE_STEPS;
      case 3: return C.COMPLICATION_TYPE_CALORIES;
      case 4: return C.COMPLICATION_TYPE_BODY_BATTERY;
      case 5: return C.COMPLICATION_TYPE_STRESS;
      case 6: return C.COMPLICATION_TYPE_PULSE_OX;
      case 7: return C.COMPLICATION_TYPE_RESPIRATION_RATE;
      case 8: return C.COMPLICATION_TYPE_INTENSITY_MINUTES;
      case 9: return C.COMPLICATION_TYPE_FLOORS_CLIMBED;
      case 10: return C.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE;
      case 11: return C.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE;
      case 12: return C.COMPLICATION_TYPE_ALTITUDE;
      case 13: return C.COMPLICATION_TYPE_SEA_LEVEL_PRESSURE;
      case 14: return C.COMPLICATION_TYPE_SUNRISE;
      case 15: return C.COMPLICATION_TYPE_SUNSET;
      case 16: return C.COMPLICATION_TYPE_DATE;
      case 17: return C.COMPLICATION_TYPE_WEEKDAY_MONTHDAY;
      case 18: return C.COMPLICATION_TYPE_CALENDAR_EVENTS;
      case 19: return C.COMPLICATION_TYPE_BATTERY;
    }
    return null;
  }

  subscribeComps() {
    if (!this._compCbRegistered) {
      Complications.registerComplicationChangeCallback(this.onComplicationChange.bind(this));
      this._compCbRegistered = true;
    }
    Complications.unsubscribeFromAllUpdates();
    for (var i = 0; i < SLOT_COUNT; i++) {
      if (this._compId[i] !== null) {
        Complications.subscribeToUpdates(this._compId[i]);
        this._compVal[i] = this.compValue(this._compId[i]);
      }
    }
  }

  compValue(id) {
    if (id === null) {
      return '';
    }
    var c = Complications.getComplication(id);
    if (c !== null && c.value !== null) {
      var v = c.value;
      // .toNumber() first: format("%d") on a Float mangles large values.
      var vs = (typeof v === 'number' && !Number.isInteger(v))
        ? fmt(Math.trunc(v), '%d') : String(v);
      var t = id.getType();
      var pct = t === Complications.COMPLICATION_TYPE_BATTERY
        || t === Complications.COMPLICATION_TYPE_BODY_BATTERY
        || t === Complications.COMPLICATION_TYPE_PULSE_OX;
      if (pct && vs.indexOf('%') < 0) {
        vs += '%';
      }
      return vs;
    }
    return '';
  }

  // The well-known activity types are read from the device API directly: the subscribed
  // complication value is redundant for them and unreliable for STEPS (reported scaled to
  // thousands as a Float, e.g. 12.405 for 12405, which truncates to "12").
  slotValue(slot) {
    var id = this._compId[slot];
    var t = (id !== null) ? id.getType() : null;
    if (t === Complications.COMPLICATION_TYPE_HEART_RATE) { return this.heartRateText(); }
    if (t === Complications.COMPLICATION_TYPE_STEPS) { return this.stepsText(); }
    if (t === Complications.COMPLICATION_TYPE_INTENSITY_MINUTES) { return this.intensityMinutesText(); }
    if (t === Complications.COMPLICATION_TYPE_FLOORS_CLIMBED) { return this.floorsText(); }
    if (t === Complications.COMPLICATION_TYPE_DATE) { return this.dateText(); }
    // No subscription cache here: read live.
    var v = this.compValue(id);
    if (v.length > 0) {
      return v;
    }
    return '--';
  }

  compLabel(type) {
    var C = Complications;
    if (type === C.COMPLICATION_TYPE_HEART_RATE) { return 'HR'; }
    if (type === C.COMPLICATION_TYPE_STEPS) { return 'STP'; }
    if (type === C.COMPLICATION_TYPE_CALORIES) { return 'CAL'; }
    if (type === C.COMPLICATION_TYPE_BODY_BATTERY) { return 'BB'; }
    if (type === C.COMPLICATION_TYPE_STRESS) { return 'STR'; }
    if (type === C.COMPLICATION_TYPE_PULSE_OX) { return 'OX'; }
    if (type === C.COMPLICATION_TYPE_RESPIRATION_RATE) { return 'RSP'; }
    if (type === C.COMPLICATION_TYPE_INTENSITY_MINUTES) { return 'IM'; }
    if (type === C.COMPLICATION_TYPE_FLOORS_CLIMBED) { return 'FL'; }
    if (type === C.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE) { return 'RUN'; }
    if (type === C.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE) { return 'BIK'; }
    if (type === C.COMPLICATION_TYPE_ALTITUDE) { return 'ALT'; }
    if (type === C.COMPLICATION_TYPE_SEA_LEVEL_PRESSURE) { return 'BAR'; }
    if (type === C.COMPLICATION_TYPE_SUNRISE) { return 'R'; }
    if (type === C.COMPLICATION_TYPE_SUNSET) { return 'S'; }
    if (type === C.COMPLICATION_TYPE_DATE) { return ''; }
    if (type === C.COMPLICATION_TYPE_WEEKDAY_MONTHDAY) { return ''; }
    if (type === C.COMPLICATION_TYPE_CALENDAR_EVENTS) { return 'EVT'; }
    if (type === C.COMPLICATION_TYPE_BATTERY) { return 'BAT'; }
    return '?';
  }

  cardinalLabel(type) {
    var C = Complications;
    if (type === C.COMPLICATION_TYPE_STEPS) { return 'steps'; }
    if (type === C.COMPLICATION_TYPE_CALORIES) { return 'cal'; }
    if (type === C.COMPLICATION_TYPE_BODY_BATTERY) { return 'body'; }
    if (type === C.COMPLICATION_TYPE_STRESS) { return 'stress'; }
    if (type === C.COMPLICATION_TYPE_PULSE_OX) { return 'spo2'; }
    if (type === C.COMPLICATION_TYPE_RESPIRATION_RATE) { return 'resp'; }
    if (type === C.COMPLICATION_TYPE_INTENSITY_MINUTES) { return 'int'; }
    if (type === C.COMPLICATION_TYPE_FLOORS_CLIMBED) { return 'floors'; }
    if (type === C.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE) { return 'run'; }
    if (type === C.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE) { return 'bike'; }
    if (type === C.COMPLICATION_TYPE_BATTERY) { return 'bat'; }
    if (type === C.COMPLICATION_TYPE_HEART_RATE) { return 'hr'; }
    return '';
  }

  compInline(slot, fallback) {
    if (this._compOff[slot]) {
      return '';
    }
    var id = this._compId[slot];
    if (id === null) {
      return fallback;
    }
    var lbl = this.compLabel(id.getType());
    var val = this.slotValue(slot);
    return (lbl.length > 0) ? (lbl + ' ' + val) : val;
  }

  nwFieldText() {
    if (this._compOff[SLOT_NW]) {
      return '';
    }
    var id = this._compId[SLOT_NW];
    if (id === null) {
      return this.sunText();
    }
    var t = id.getType();
    if (t === Complications.COMPLICATION_TYPE_SUNRISE || t === Complications.COMPLICATION_TYPE_SUNSET) {
      return this.sunText();
    }
    return this.compInline(SLOT_NW, this.sunText());
  }

  onComplicationChange() {
    WatchUi.requestUpdate();
  }

  // The .mc renders these into a cached pool buffer because drawRadialText costs ~7 ms a
  // label. Retained SVG needs no such cache, so they draw straight through -- in the same
  // z-order the buffer had (labels, then gradient arcs, then second ticks).
  drawRadialFields(dc, cx, cy, radius, fullR) {
    if (this._vectorFont === null) {
      return;
    }
    var imText = this.compInline(SLOT_NE, 'IM ' + this.intensityMinutesText());
    var sun = this.nwFieldText();
    var utc = this.swFieldText();
    var fl = this.compInline(SLOT_SE, 'FL ' + this.floorsText());

    // Angle is degrees counter-clockwise from 3 o'clock. Top text uses CW (renders outside
    // the baseline), bottom uses CCW (renders inside it), so push the bottom radius out to
    // keep all four the same distance.
    var rTop = radius * 0.82;
    var rBot = rTop + this.fontH(dc, Graphics.FONT_XTINY) * 0.75;
    var cw = Graphics.RADIAL_TEXT_DIRECTION_CLOCKWISE;
    var ccw = Graphics.RADIAL_TEXT_DIRECTION_COUNTER_CLOCKWISE;
    dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
    dc.drawRadialText(cx, cy, this._vectorFont, imText, Graphics.TEXT_JUSTIFY_CENTER, 45, rTop, cw);
    dc.drawRadialText(cx, cy, this._vectorFont, sun, Graphics.TEXT_JUSTIFY_CENTER, 135, rTop, cw);
    dc.drawRadialText(cx, cy, this._vectorFont, utc, Graphics.TEXT_JUSTIFY_CENTER, 225, rBot, ccw);
    dc.drawRadialText(cx, cy, this._vectorFont, fl, Graphics.TEXT_JUSTIFY_CENTER, 315, rBot, ccw);

    if (!this._isSleeping && this._gradientOn) {
      if (this._gradArcs === null) {
        this.buildGradientArcs(cx, cy, Math.trunc(radius * 0.97));
      }
      this.drawGradientArcs(dc);
    }
    if ((!this._isSleeping || this._secTickAod) && !(this._secTickHidden && this._secMajorHidden)) {
      this.drawSecTicks(dc, cx, cy, fullR);
    }
  }

  // Four thin arcs, each fading black -> light gray -> black through short sub-arcs.
  buildGradientArcs(cx, cy, r) {
    this._gradCx = cx;
    this._gradCy = cy;
    this._gradR = r;
    var specs = [[45, 0.8], [135, 1.0], [225, 0.6], [315, 0.6]];
    var spanDeg = 30;
    var segs = 12;
    var arcs = new Array(specs.length);
    for (var n = 0; n < specs.length; n++) {
      var centerDeg = specs[n][0];
      var intensity = specs[n][1];
      // Sub-arcs overlap by 1 deg so the joins leave no gap.
      var steps = new Array(segs);
      for (var k = 0; k < segs; k++) {
        var t0 = k / (segs * 1.0);
        var t1 = (k + 1) / (segs * 1.0);
        var a0 = centerDeg - spanDeg + 2.0 * spanDeg * t0;
        var a1 = centerDeg - spanDeg + 2.0 * spanDeg * t1;
        var lvl = intensity * Math.sin(Math.PI * (t0 + t1) / 2.0);
        var g = Math.trunc(lvl * 170);
        steps[k] = [Math.trunc(a0 - 1.0), Math.trunc(a1 + 1.0), (g << 16) | (g << 8) | g];
      }
      arcs[n] = steps;
    }
    this._gradArcs = arcs;
  }

  drawGradientArcs(dc) {
    dc.setPenWidth(2);
    for (var n = 0; n < this._gradArcs.length; n++) {
      var steps = this._gradArcs[n];
      for (var k = 0; k < steps.length; k++) {
        var s = steps[k];
        dc.setColor(s[2], Graphics.COLOR_TRANSPARENT);
        dc.drawArc(this._gradCx, this._gradCy, this._gradR,
          Graphics.ARC_COUNTER_CLOCKWISE, s[0], s[1]);
      }
    }
  }

  intensityMinutesText() {
    var info = ActivityMonitor.getInfo();
    if (info !== null && info.activeMinutesWeek !== null) {
      return String(info.activeMinutesWeek.total);
    }
    return '--';
  }

  floorsText() {
    var info = ActivityMonitor.getInfo();
    if (info !== null && info.floorsClimbed !== null) {
      return String(info.floorsClimbed);
    }
    return '--';
  }

  // SW field: a short timezone label + the time at that zone's offset. DST is judged
  // against the zone's standard-time local date+time so the changeover lands near 02:00.
  swFieldText() {
    if (this._swOff) {
      return '';
    }
    var i = this._tzStyle;
    if (i < 0 || i >= TZ_OFFSET.length) {
      i = 0;
    }
    var stdOff = TZ_OFFSET[i];
    var ld = Gregorian.utcInfo(new Time.Moment(Time.now().value() + Math.trunc(stdOff * 3600)),
      Time.FORMAT_SHORT);
    var nowFrac = Cal.doy(ld.year, ld.month, ld.day) + (ld.hour + ld.min / 60.0) / 24.0;
    var off = stdOff + Cal.dstHours(TZ_DST[i], ld.year, nowFrac);
    var info = Gregorian.utcInfo(new Time.Moment(Time.now().value() + Math.trunc(off * 3600)),
      Time.FORMAT_SHORT);
    return TZ_LABEL[i] + ' ' + Lang.format('$1$:$2$',
      [fmt(info.hour, '%02d'), fmt(info.min, '%02d')]);
  }

  // Cached after the first known location: the hemisphere never changes within a session,
  // so this must not leak a per-frame lookup into the wind-barb draw.
  observerSouthern() {
    if (this._southernKnown) {
      return this._southern;
    }
    var loc = this.observerLoc();
    if (loc !== null) {
      this._southern = loc.toRadians()[0] < 0.0;
      this._southernKnown = true;
    }
    return this._southern;
  }

  // GPS first, then the weather observation point. An out-of-range latitude is only ever the
  // simulator's uninitialised GPS, so it substitutes Gothenburg; a genuinely null location
  // returns null, so the moon draws the upright phase rather than a fake inclination.
  observerLoc() {
    var loc = null;
    var pinfo = Position.getInfo();
    if (pinfo !== null && pinfo.position !== null) {
      loc = pinfo.position;
    }
    if (this.locUnusable(loc)) {
      loc = this.sunLocation();
    }
    if (!this.locUnusable(loc)) {
      return loc;
    }
    if (loc !== null) {
      return new Position.Location({ latitude: 57.6114, longitude: 11.7858 });
    }
    return null;
  }

  locUnusable(loc) {
    if (loc === null) {
      return true;
    }
    var latR = loc.toRadians()[0];
    return latR > 1.58 || latR < -1.58;
  }

  sunLocation() {
    if (Toybox.has('Weather')) {
      var conditions = Weather.getCurrentConditions();
      if (conditions !== null && conditions.observationLocationPosition !== null) {
        return conditions.observationLocationPosition;
      }
    }
    var info = Position.getInfo();
    if (info !== null && info.position !== null) {
      return info.position;
    }
    return null;
  }

  // Next sun event: sunset during the day, otherwise sunrise. Prefixed R / S.
  sunText() {
    if (!Toybox.has('Weather')) {
      return '--';
    }
    var location = this.sunLocation();
    if (location === null) {
      return '--';
    }
    var now = Time.now();
    var sunrise = Weather.getSunrise(location, now);
    var sunset = Weather.getSunset(location, now);
    if (sunrise === null || sunset === null) {
      return '--';
    }
    var nowSec = now.value();
    var moment = sunrise;
    var prefix = 'R ';
    if (nowSec > sunrise.value() && nowSec < sunset.value()) {
      moment = sunset;
      prefix = 'S ';
    }
    var t = Gregorian.info(moment, Time.FORMAT_SHORT);
    return prefix + Lang.format('$1$:$2$', [fmt(t.hour, '%d'), fmt(t.min, '%02d')]);
  }

  // Inner 24-hour day/night ring: dark track, amber daylight arc, pointer at now.
  // Midnight at the top, noon at the bottom.
  drawDayNightArc(dc, cx, cy, radius) {
    var r = Math.trunc(radius * RING_R_FRAC);

    var now = Time.now();
    var sr = null;
    var ss = null;
    if (Toybox.has('Weather')) {
      var loc = this.sunLocation();
      if (loc !== null) {
        sr = Weather.getSunrise(loc, now);
        ss = Weather.getSunset(loc, now);
      }
    }

    dc.setPenWidth(2);
    dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
    dc.drawArc(cx, cy, r, Graphics.ARC_CLOCKWISE, 0, 360);

    if (!this._isSleeping) {
      var tIn = radius * 0.33;
      var tOut = radius * 0.37;
      if (this._tickSin === null) {
        var ts24 = new Array(24);
        var tc24 = new Array(24);
        for (var i = 0; i < 24; i++) {
          var ta = i * Math.PI / 12.0;
          ts24[i] = Math.sin(ta);
          tc24[i] = Math.cos(ta);
        }
        this._tickSin = ts24;
        this._tickCos = tc24;
      }
      for (var j = 0; j < 24; j++) {
        var ts = this._tickSin[j];
        var tc = this._tickCos[j];
        if (j % 6 === 0) {
          dc.setPenWidth(2);
        } else {
          dc.setPenWidth(1);
        }
        dc.drawLine(cx + tIn * ts, cy - tIn * tc, cx + tOut * ts, cy - tOut * tc);
      }
      // The daylight-arc midpoint is solar transit: due south in the northern hemisphere,
      // due north in the southern.
      var peakDeg = this.hourToArcDegrees(12.0);
      if (sr !== null && ss !== null) {
        var dsr = this.hourToArcDegrees(this.localHour(sr));
        var dss = this.hourToArcDegrees(this.localHour(ss));
        var span = dsr - dss;
        while (span < 0) {
          span += 360;
        }
        peakDeg = dsr - span / 2;
      }
      var southDeg = this.observerSouthern() ? peakDeg + 180 : peakDeg;
      this.drawSunRing(dc, cx, cy, Math.trunc(radius * 0.40), southDeg);

      // Needs real sun data (else peakDeg is just civil noon at the bottom).
      if (this._nsMarkers && sr !== null && ss !== null) {
        var ringOuter = Math.trunc(radius * 0.40);
        this.drawCompassMark(dc, cx, cy, ringOuter, southDeg, true, 0xaaaaaa);
        this.drawCompassMark(dc, cx, cy, ringOuter, southDeg + 180, false, 0x555555);
      }
    }

    if (sr !== null && ss !== null) {
      dc.setPenWidth(this._isSleeping ? 2 : 3);
      dc.setColor(this._accentColor, Graphics.COLOR_TRANSPARENT);
      dc.drawArc(cx, cy, r, Graphics.ARC_CLOCKWISE,
        this.hourToArcDegrees(this.localHour(sr)), this.hourToArcDegrees(this.localHour(ss)));
    }

    var pointerColor = this._accentColor;
    var clock = System.getClockTime();
    var h = clock.hour + clock.min / 60.0;
    // Moon dot: its gap to the amber now-pointer is the moon-sun elongation (from RA, so it
    // tracks smoothly with no transit-flip jump). Painted before the now-pointer, which wins
    // on overlap near new moon.
    if (!this._isSleeping) {
      this.ensureMrs();
      if (!this._moonArcHidden && this._mrsState !== 2 && this._mrsState !== 3) {
        var mta = h * Math.PI / 12.0 - this._moonElongRad;
        dc.setColor(this._moonArcColor, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(cx + r * Math.sin(mta), cy - r * Math.cos(mta), 4);
      }
    }
    var a = h * Math.PI / 12.0;
    var px = cx + r * Math.sin(a);
    var py = cy - r * Math.cos(a);
    dc.setColor(pointerColor, Graphics.COLOR_TRANSPARENT);
    dc.fillCircle(px, py, 5);
    dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
    dc.fillCircle(px, py, 2);
  }

  drawSunRing(dc, cx, cy, r, peakDeg) {
    var segs = 8;
    dc.setPenWidth(1);
    for (var k = 0; k < segs; k++) {
      var a0 = k * 360.0 / segs;
      var a1 = (k + 1) * 360.0 / segs;
      var mid = (a0 + a1) / 2.0;
      var level = (1.0 + Math.cos((mid - peakDeg) * Math.PI / 180.0)) / 2.0;
      var g = Math.trunc(85 + level * 85);
      dc.setColor((g << 16) | (g << 8) | g, Graphics.COLOR_TRANSPARENT);
      dc.drawArc(cx, cy, r, Graphics.ARC_COUNTER_CLOCKWISE, Math.trunc(a0), Math.trunc(a1));
    }
  }

  // Base on the ring at radius r, apex pointing inward. filled = south, outline = north.
  drawCompassMark(dc, cx, cy, r, deg, filled, color) {
    var a = deg * Math.PI / 180.0;
    var ca = Math.cos(a);
    var sa = Math.sin(a);
    var hw = r * 0.05;
    // Pull the base centre in so the corners land on the ring, not just beyond it.
    var rBase = Math.sqrt(r * r - hw * hw);
    var rApex = r - r * 0.12;
    var bx = cx + rBase * ca;
    var by = cy - rBase * sa;
    var apx = cx + rApex * ca;
    var apy = cy - rApex * sa;
    var b1x = bx + hw * sa;
    var b1y = by + hw * ca;
    var b2x = bx - hw * sa;
    var b2y = by - hw * ca;
    dc.setColor(color, Graphics.COLOR_TRANSPARENT);
    if (filled) {
      dc.fillPolygon([
        [Math.trunc(apx), Math.trunc(apy)],
        [Math.trunc(b1x), Math.trunc(b1y)],
        [Math.trunc(b2x), Math.trunc(b2y)],
      ]);
    } else {
      dc.setPenWidth(1);
      dc.drawLine(apx, apy, b1x, b1y);
      dc.drawLine(b1x, b1y, b2x, b2y);
      dc.drawLine(b2x, b2y, apx, apy);
    }
  }

  localHour(moment) {
    var i = Gregorian.info(moment, Time.FORMAT_SHORT);
    return i.hour + i.min / 60.0;
  }

  // Hour-of-day -> drawArc degrees (0 = 3 o'clock, CCW positive), midnight top, noon bottom.
  hourToArcDegrees(h) {
    var d = 90.0 - 15.0 * h;
    if (d < 0.0) {
      d += 360.0;
    }
    return Math.trunc(d);
  }

  drawDataFields(dc, cx, cy, radius) {
    var off = radius * 0.58;

    this.drawCardinalComp(dc, cx, cy - off, SLOT_N, true);
    this.drawCardinalComp(dc, cx, cy + off + radius * 0.02, SLOT_S, false);

    // Left (W): the weather composite by default, else a complication.
    var leftX = cx - off - radius * 0.05;
    if (this._compOff[SLOT_W]) {
      // hidden -- draw nothing
    } else if (this._wStepsHr) {
      this.drawStepsHr(dc, leftX, cy);
    } else if (this._compId[SLOT_W] === null) {
      var cond = this.currentConditions();
      this.drawWeatherIcon(dc, leftX, cy - 16, 16);
      if (!this._isSleeping && cond !== null && cond.precipitationChance !== null
          && cond.precipitationChance >= 20) {
        this.drawPrecipBar(dc, leftX, cy + 3, radius * 0.18, cond.precipitationChance);
      }
      this.drawValue(dc, leftX, cy + 22, this.temperatureText(), SLOT_W);
      if (!this._isSleeping && cond !== null && cond.windSpeed !== null
          && cond.windBearing !== null && cond.windSpeed >= 2.0) {
        this.drawWindBarb(dc, leftX - radius * 0.22, cy - radius * 0.02, radius * 0.11,
          cond.windSpeed, cond.windBearing);
      }
    } else {
      this.drawSideComp(dc, leftX, cy - 16, this._skipLabels ? cy : cy + 22, SLOT_W);
    }

    // Right (E): date above the time by default, else a complication.
    var rightX = cx + off + radius * 0.07;
    var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
    if (this._compOff[SLOT_E]) {
      // hidden -- draw nothing
    } else if (this._ePersian) {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.drawText(rightX, cy - 16, this.vfont(Graphics.FONT_XTINY, SLOT_E),
        this.persianDateText(), just);
      this.drawValue(dc, rightX, cy + 22, this.tehranTimeText(), SLOT_E);
    } else if (this._eDateWeekday) {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      if (this._wStepsHr) {
        // W is the small two-line steps+HR composite: match it so E and W align.
        var dy = this.fontH(dc, Graphics.FONT_XTINY) * 0.5;
        dc.drawText(rightX, cy - dy, this.vfont(Graphics.FONT_XTINY, SLOT_E), this.dateText(), just);
        dc.drawText(rightX, cy + dy, this.vfont(Graphics.FONT_XTINY, SLOT_E), this.weekdayText(), just);
      } else {
        dc.drawText(rightX, cy - 16, this.vfont(Graphics.FONT_XTINY, SLOT_E), this.dateText(), just);
        this.drawValue(dc, rightX, cy + 22, this.weekdayText(), SLOT_E);
      }
    } else if (this._compId[SLOT_E] === null) {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.drawText(rightX, cy - 16, this.vfont(Graphics.FONT_XTINY, SLOT_E), this.dateText(), just);
      this.drawValue(dc, rightX, cy + 22, this.timeOfDayText(), SLOT_E);
    } else {
      this.drawSideComp(dc, rightX, cy - 16, this._skipLabels ? cy : cy + 22, SLOT_E);
    }
  }

  drawSideComp(dc, x, topY, valY, slot) {
    var id = this._compId[slot];
    var t = (id !== null) ? id.getType() : null;
    var lbl = this.cardinalLabel(t);
    if (!this._skipLabels && lbl.length > 0) {
      dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
      var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
      dc.drawText(x, topY, this._labelFont !== null ? this._labelFont : Graphics.FONT_XTINY,
        lbl, just);
    }
    this.drawValue(dc, x, valY, this.slotValue(slot), slot);
  }

  // Tehran is UTC+3:30, no DST (Iran dropped it in 2022).
  tehranInfo() {
    return Gregorian.utcInfo(new Time.Moment(Time.now().value() + 12600), Time.FORMAT_SHORT);
  }

  persianDateText() {
    var t = this.tehranInfo();
    var j = Cal.toJalali(t.year, t.month, t.day);
    // Four letters where the name allows; Tir and Dey are only three.
    var mon = ['Farv', 'Ordi', 'Khor', 'Tir', 'Mord', 'Shah', 'Mehr', 'Aban', 'Azar', 'Dey', 'Bahm', 'Esfa'];
    return fmt(j[2], '%d') + ' ' + mon[j[1] - 1];
  }

  tehranTimeText() {
    var t = this.tehranInfo();
    return Lang.format('$1$:$2$', [fmt(t.hour, '%d'), fmt(t.min, '%02d')]);
  }

  drawValue(dc, x, y, value, slot) {
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    dc.drawText(x, y, this.vfont(Graphics.FONT_TINY, slot), value,
      Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
  }

  smallForSlot(slot) {
    if (slot === SLOT_N) { return this._smallValuesN; }
    if (slot === SLOT_S) { return this._smallValuesS; }
    if (slot === SLOT_E) { return this._smallValuesE; }
    if (slot === SLOT_W) { return this._smallValuesW; }
    return false;
  }

  // The proportional vector font for a bitmap role, or the bitmap font itself when no
  // scalable face was available (the fallback).
  roleFont(bm) {
    if (bm === Graphics.FONT_TINY) { return this._valueFont !== null ? this._valueFont : bm; }
    if (bm === Graphics.FONT_XTINY) { return this._xtinyFont !== null ? this._xtinyFont : bm; }
    return bm;
  }

  // Measured on the resolved font so layout offsets track the rendered glyphs.
  fontH(dc, bm) {
    return dc.getFontHeight(this.roleFont(bm));
  }

  vfont(current, slot) {
    if (this.smallForSlot(slot)) {
      return this._labelFont !== null ? this._labelFont : Graphics.FONT_XTINY;
    }
    return this.roleFont(current);
  }

  drawPrecipBar(dc, x, y, w, chance) {
    var x0 = x - w / 2.0;
    dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
    dc.fillRectangle(x0, y, w, 2);
    var fw = Math.trunc(w * chance / 100.0);
    if (fw > 0) {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.fillRectangle(x0, y, fw, 2);
    }
  }

  // Value in data colour, with a small adornment above (N) or below (S): the heart icon for
  // heart rate, otherwise a tiny-font type label.
  drawCardinalComp(dc, x, y, slot, isNorth) {
    if (this._compOff[slot]) {
      return;
    }
    // Compact look: when W and E are both two-line composites, shrink N/S to match.
    var cardFont = (this._wStepsHr && this._eDateWeekday) ? Graphics.FONT_XTINY : Graphics.FONT_TINY;
    var textH = this.fontH(dc, cardFont);
    if (slot === SLOT_N && this._nText) {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.drawText(x, y - textH * 0.25, this.vfont(cardFont, slot), this._text,
        Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
      return;
    }
    if (this._compWeather[slot]) {
      this.drawWeatherInline(dc, x, y + (isNorth ? -textH * 0.6 : textH * 0.6), textH,
        this.vfont(cardFont, slot));
      return;
    }
    if (slot === SLOT_S && this._sPersian) {
      this.drawPersianSmall(dc, x, y + textH * 0.6);
      return;
    }
    var id = this._compId[slot];
    var t = (id !== null) ? id.getType() : null;

    // Nudge the field outward a touch so the label clears the ring.
    var vy = y;
    var vvy = 0.0;
    if (t !== null && t !== Complications.COMPLICATION_TYPE_HEART_RATE) {
      vy += isNorth ? -textH * 0.50 : textH * 0.55;
      vvy = isNorth ? -textH * 0.15 : textH * 0.10;
    } else if (t !== null && t === Complications.COMPLICATION_TYPE_HEART_RATE) {
      vy += isNorth ? -textH * 0.15 : 0.0;
      vvy = isNorth ? textH * 0.10 : 0.0;
    }

    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    dc.drawText(x, vy - vvy, this.vfont(cardFont, slot), this.slotValue(slot),
      Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);

    if (t === Complications.COMPLICATION_TYPE_HEART_RATE) {
      if (!this._isSleeping) {
        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        var iconH = this.fontH(dc, Graphics.FONT_XTINY) * 0.65;
        this.drawHeart(dc, x, isNorth ? (vy - textH) : (vy + textH), iconH / 0.6875);
      }
    } else if (t !== null) {
      dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
      var ly = isNorth ? (vy - textH * 0.7) : (vy + textH * 0.7);
      var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
      dc.drawText(x, ly, this._labelFont !== null ? this._labelFont : Graphics.FONT_XTINY,
        this.cardinalLabel(t), just);
    }
  }

  // Weather icon + temperature on one line, no wind barb or label.
  drawWeatherInline(dc, x, y, textH, font) {
    var temp = this.temperatureText();
    var r = Math.trunc(textH * 0.45);
    var gap = 4;
    var tw = dc.getTextWidthInPixels(temp, font);
    var left = x - (2 * r + gap + tw) / 2;
    this.drawWeatherIcon(dc, left + r, y, r);
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    dc.drawText(left + 2 * r + gap, y, font, temp,
      Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER);
  }

  // Jalali date over Tehran time, both in the smaller font.
  drawPersianSmall(dc, x, y) {
    var fh = this.fontH(dc, Graphics.FONT_XTINY);
    var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    dc.drawText(x, y - fh * 0.5, this.vfont(Graphics.FONT_XTINY, SLOT_S), this.persianDateText(), just);
    dc.drawText(x, y + fh * 0.5, this.vfont(Graphics.FONT_XTINY, SLOT_S), this.tehranTimeText(), just);
  }

  // HR (heart + value) over steps (plain centred value), two small-font lines.
  drawStepsHr(dc, x, cy) {
    var steps = this.stepsText();
    var hr = this.heartRateText();
    var fh = this.fontH(dc, Graphics.FONT_XTINY);
    var dy = fh * 0.5;
    var lx = x - 8;
    var hsize = fh * 0.6;
    var gap = 4;
    var vf = this.vfont(Graphics.FONT_XTINY, SLOT_W);
    var hw = dc.getTextWidthInPixels(hr, vf);
    var left = lx - (hsize + gap + hw) / 2.0;
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    this.drawHeart(dc, left + hsize / 2.0, cy - dy, hsize);
    dc.drawText(left + hsize + gap, cy - dy, vf, hr,
      Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER);
    dc.drawText(lx, cy + dy, vf, steps,
      Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
  }

  // The classic parametric heart curve as one filled polygon. The shape is constant, so the
  // unit curve is built once (+6 recentre baked into hy) and only scaled per frame.
  drawHeart(dc, cx, cy, w) {
    if (this._heartHx === null) {
      var n = 40;
      var hxs = new Array(n);
      var hys = new Array(n);
      for (var i = 0; i < n; i++) {
        var t = i * (Math.PI * 2.0 / n);
        var st = Math.sin(t);
        hxs[i] = 16.0 * st * st * st;
        hys[i] = 13.0 * Math.cos(t) - 5.0 * Math.cos(2.0 * t)
          - 2.0 * Math.cos(3.0 * t) - Math.cos(4.0 * t) + 6.0;
      }
      this._heartHx = hxs;
      this._heartHy = hys;
    }
    var scale = w / 32.0;
    var hx = this._heartHx;
    var hy = this._heartHy;
    var steps = hx.length;
    var pts = new Array(steps);
    for (var k = 0; k < steps; k++) {
      pts[k] = [Math.trunc(cx + scale * hx[k]), Math.trunc(cy - scale * hy[k])];
    }
    dc.fillPolygon(pts);
  }

  heartRateText() {
    var act = Activity.getActivityInfo();
    if (act !== null && act.currentHeartRate !== null) {
      return String(act.currentHeartRate);
    }
    var sample = ActivityMonitor.getHeartRateHistory(1, true).next();
    if (sample !== null && sample.heartRate !== null
        && sample.heartRate !== ActivityMonitor.INVALID_HR_SAMPLE) {
      return String(sample.heartRate);
    }
    return '--';
  }

  stepsText() {
    var info = ActivityMonitor.getInfo();
    if (info !== null && info.steps !== null) {
      return String(info.steps);
    }
    return '--';
  }

  temperatureText() {
    var conditions = this.currentConditions();
    if (conditions !== null && conditions.temperature !== null) {
      var value = conditions.temperature;
      if (System.getDeviceSettings().temperatureUnits === System.UNIT_STATUTE) {
        value = value * 9.0 / 5.0 + 32.0;
      }
      return fmt(Math.round(value), '%d') + '°'; // nearest, not truncated
    }
    return '--';
  }

  timeOfDayText() {
    var clock = System.getClockTime();
    var hour = clock.hour;
    if (!System.getDeviceSettings().is24Hour) {
      hour = hour % 12;
      if (hour === 0) {
        hour = 12;
      }
    }
    return Lang.format('$1$:$2$', [fmt(hour, '%d'), fmt(clock.min, '%02d')]);
  }

  dateText() {
    var info = Gregorian.info(Time.now(), Time.FORMAT_MEDIUM);
    return Lang.format('$1$ $2$', [fmt(info.day, '%02d'), info.month]);
  }

  weekdayText() {
    var info = Gregorian.info(Time.now(), Time.FORMAT_SHORT);
    var names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return names[Cal.weekday(info.year, info.month, info.day)];
  }

  currentConditions() {
    if (Toybox.has('Weather')) {
      return Weather.getCurrentConditions();
    }
    return null;
  }

  drawWeatherIcon(dc, x, y, r) {
    var conditions = this.currentConditions();
    var category = 'cloud';
    if (conditions !== null && conditions.condition !== null) {
      category = this.weatherCategory(conditions.condition);
    }

    if (category === 'clear') {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.fillCircle(x, y, r * 0.6);
      dc.setPenWidth(2);
      for (var i = 0; i < 8; i++) {
        var a = i / 8.0 * Math.PI * 2.0;
        var s = Math.sin(a);
        var c = Math.cos(a);
        dc.drawLine(x + r * 0.8 * s, y - r * 0.8 * c, x + r * 1.15 * s, y - r * 1.15 * c);
      }
      return;
    }

    if (category === 'fog') {
      // Stacked horizontal lines with staggered ends (drifting fog/haze).
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.setPenWidth(2);
      for (var k = 0; k < 4; k++) {
        var ly = y - r * 0.55 + k * r * 0.36;
        var inset = (k % 2 === 0) ? r * 0.22 : 0.0;
        dc.drawLine(x - r * 0.85 + inset, ly, x + r * 0.85 - inset, ly);
      }
      return;
    }

    // Cloud body shared by cloud / rain / snow / storm.
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    var cloudY = (category === 'cloud') ? y : y - r * 0.4;
    dc.fillCircle(x - r * 0.55, cloudY, r * 0.45);
    dc.fillCircle(x + r * 0.5, cloudY, r * 0.42);
    dc.fillCircle(x, cloudY - r * 0.35, r * 0.5);
    dc.fillRectangle(x - r * 0.95, cloudY, r * 1.9, r * 0.5);

    if (category === 'rain') {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.setPenWidth(2);
      for (var m = -1; m <= 1; m++) {
        var dx = x + m * r * 0.5;
        dc.drawLine(dx, cloudY + r * 0.6, dx - r * 0.15, cloudY + r * 1.1);
      }
    } else if (category === 'snow') {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      for (var n = -1; n <= 1; n++) {
        dc.fillCircle(x + n * r * 0.5, cloudY + r * 0.85, 2);
      }
    } else if (category === 'storm') {
      dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
      dc.setPenWidth(3);
      dc.drawLine(x + r * 0.13, cloudY + r * 0.40, x - r * 0.13, cloudY + r * 0.92);
      dc.drawLine(x - r * 0.13, cloudY + r * 0.92, x + r * 0.07, cloudY + r * 0.92);
      dc.drawLine(x + r * 0.07, cloudY + r * 0.92, x - r * 0.13, cloudY + r * 1.40);
    }
  }

  // Meteorological staff pointing into the wind; feathers encode knots (half 5 / full 10 /
  // pennant 50), capped 60 kt. bearingDeg is the direction the wind blows FROM.
  drawWindBarb(dc, x, y, len, speedMps, bearingDeg) {
    var kt = speedMps * 1.94384;
    var units = Math.trunc((kt + 2.5) / 5.0); // count of 5-kt units (nearest 5)
    if (units > 12) {
      units = 12;
    }
    dc.setColor(this._dataColor, Graphics.COLOR_TRANSPARENT);
    dc.setPenWidth(1);
    if (units <= 0) {
      dc.drawCircle(x, y, 3); // calm
      return;
    }
    var rad = Math.PI / 180.0;
    var b = bearingDeg * rad;
    var dx = Math.sin(b); // along the staff, toward the wind source
    var dy = -Math.cos(b);
    var hx = (len / 2.0) * dx;
    var hy = (len / 2.0) * dy;
    var fx = x + hx; // upwind end (feathers attach here)
    var fy = y + hy;
    dc.drawLine(x - hx, y - hy, fx, fy);

    var full = len * 0.36;
    var half = len * 0.20;
    var step = len * 0.18;
    // Feathers slant back to one side -- mirrored in the southern hemisphere.
    var side = this.observerSouthern() ? -105.0 : 105.0;
    var fAng = Math.atan2(dy, dx) + side * rad;
    var fdx = Math.cos(fAng);
    var fdy = Math.sin(fAng);

    var pos = 0.0; // distance from the upwind end inward
    if (units >= 10) { // one pennant (50 kt)
      var pxx = fx - step * dx;
      var pyy = fy - step * dy;
      dc.fillPolygon([
        [Math.trunc(fx), Math.trunc(fy)],
        [Math.trunc(fx + full * fdx), Math.trunc(fy + full * fdy)],
        [Math.trunc(pxx), Math.trunc(pyy)],
      ]);
      pos = step * 1.6;
      units -= 10;
    }
    // PORT NOTE: `units / 2` is an integer division in the .mc and decides the loop count,
    // so it must truncate here or 5 kt units draw an extra feather.
    for (var i = 0; i < Math.trunc(units / 2); i++) { // full feathers (10 kt)
      var ax = fx - pos * dx;
      var ay = fy - pos * dy;
      dc.drawLine(ax, ay, ax + full * fdx, ay + full * fdy);
      pos += step;
    }
    if (units % 2 > 0) { // a single half feather (5 kt)
      if (pos === 0.0) { // sit it in from the tip if alone
        pos = step;
      }
      var bx = fx - pos * dx;
      var by = fy - pos * dy;
      dc.drawLine(bx, by, bx + half * fdx, by + half * fdy);
    }
  }

  // The "chance of" codes deliberately fall through to cloud: the precip bar carries the
  // probability, so the glyph stays a plain cloud rather than over-stating it.
  weatherCategory(condition) {
    var W = Weather;
    if (condition === W.CONDITION_CLEAR
        || condition === W.CONDITION_MOSTLY_CLEAR
        || condition === W.CONDITION_PARTLY_CLEAR
        || condition === W.CONDITION_FAIR
        || condition === W.CONDITION_PARTLY_CLOUDY) {
      return 'clear';
    }
    if (condition === W.CONDITION_RAIN
        || condition === W.CONDITION_LIGHT_RAIN
        || condition === W.CONDITION_HEAVY_RAIN
        || condition === W.CONDITION_SCATTERED_SHOWERS
        || condition === W.CONDITION_SHOWERS
        || condition === W.CONDITION_LIGHT_SHOWERS
        || condition === W.CONDITION_HEAVY_SHOWERS
        || condition === W.CONDITION_DRIZZLE
        || condition === W.CONDITION_FREEZING_RAIN
        || condition === W.CONDITION_UNKNOWN_PRECIPITATION) {
      return 'rain';
    }
    if (condition === W.CONDITION_SNOW
        || condition === W.CONDITION_LIGHT_SNOW
        || condition === W.CONDITION_HEAVY_SNOW
        || condition === W.CONDITION_FLURRIES
        || condition === W.CONDITION_SLEET
        || condition === W.CONDITION_ICE
        || condition === W.CONDITION_ICE_SNOW
        || condition === W.CONDITION_WINTRY_MIX
        || condition === W.CONDITION_RAIN_SNOW
        || condition === W.CONDITION_LIGHT_RAIN_SNOW
        || condition === W.CONDITION_HEAVY_RAIN_SNOW) {
      return 'snow';
    }
    if (condition === W.CONDITION_THUNDERSTORMS
        || condition === W.CONDITION_SCATTERED_THUNDERSTORMS
        || condition === W.CONDITION_CHANCE_OF_THUNDERSTORMS
        || condition === W.CONDITION_HAIL
        || condition === W.CONDITION_SQUALL
        || condition === W.CONDITION_TORNADO
        || condition === W.CONDITION_HURRICANE
        || condition === W.CONDITION_TROPICAL_STORM) {
      return 'storm';
    }
    if (condition === W.CONDITION_FOG
        || condition === W.CONDITION_MIST
        || condition === W.CONDITION_HAZE
        || condition === W.CONDITION_HAZY
        || condition === W.CONDITION_SMOKE
        || condition === W.CONDITION_DUST
        || condition === W.CONDITION_SAND
        || condition === W.CONDITION_SANDSTORM
        || condition === W.CONDITION_VOLCANIC_ASH) {
      return 'fog';
    }
    return 'cloud';
  }

  // Thin white hand with an accent tip and a black outline.
  drawSecondHand(dc, cx, cy, angle, innerR, length) {
    var sin = Math.sin(angle);
    var cos = Math.cos(angle);
    var dx = sin; var dy = -cos; var px = cos; var py = sin;
    var split = length * 0.80; // accent tip = outer ~20%
    var x0 = cx + innerR * sin;
    var y0 = cy - innerR * cos;
    var xs = cx + split * sin;
    var ys = cy - split * cos;
    var x1 = cx + length * sin;
    var y1 = cy - length * cos;
    // Outline.
    dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
    dc.setPenWidth(5);
    dc.drawLine(x0, y0, x1, y1);
    // White shaft.
    if (!this._metalHands) {
      dc.setPenWidth(3);
      dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
      dc.drawLine(x0, y0, xs, ys);
    } else {
      var sdark = this.scaleColor(0xffffff, 0.45);
      for (var i = 0; i < 3; i++) {
        var t = i / 2.0;
        var s = 1.0 - 0.85 * t;
        dc.setColor(this.lerpColor(sdark, 0xffffff, t), Graphics.COLOR_TRANSPARENT);
        this.handRect(dc, cx, cy, dx, dy, px, py, innerR, split, 1.5 * s, 1.5 * s);
      }
    }
    // Accent tip.
    if (!this._metalHands) {
      dc.setPenWidth(3);
      dc.setColor(this._accentColor, Graphics.COLOR_TRANSPARENT);
      dc.drawLine(xs, ys, x1, y1);
    } else {
      var hwTip = 1.5;
      var dark = this.scaleColor(this._accentColor, 0.45);
      var bright = this.lerpColor(this._accentColor, 0xffffff, 0.3);
      var bands = 3;
      for (var j = 0; j < bands; j++) {
        var tt = j / (bands - 1.0);
        var ss = 1.0 - 0.85 * tt;
        dc.setColor(this.lerpColor(dark, bright, tt), Graphics.COLOR_TRANSPARENT);
        this.handRect(dc, cx, cy, dx, dy, px, py, split, length, hwTip * ss, hwTip * ss);
      }
    }
    // Thin black cut at the white->accent transition.
    this.drawHandCut(dc, cx, cy, angle, split, 3.0);
  }

  // Tapered amber baton ending in an open ring ("skeleton" / pomme) tip, so the longer
  // minute hand sweeps visibly through it.
  drawHourHand(dc, cx, cy, angle, innerR, length, penWidth, color) {
    var sin = Math.sin(angle);
    var cos = Math.cos(angle);
    var dx = sin;
    var dy = -cos;
    var px = cos;
    var py = sin;
    var hw = penWidth / 2.0;
    var ringR = hw + 2.0;
    var ringCtr = length - ringR;
    var bodyEnd = length - 2.0 * ringR;
    var rcx = cx + ringCtr * dx;
    var rcy = cy + ringCtr * dy;
    // Outline (grey bevel): tapered body + ring, one pixel proud.
    dc.setColor(0x808080, Graphics.COLOR_TRANSPARENT);
    this.handRect(dc, cx, cy, dx, dy, px, py, innerR - 1.0, bodyEnd, hw + 1.0, 3.5);
    dc.setPenWidth(5);
    dc.drawCircle(rcx, rcy, ringR);
    // Fill: body tapers from full width down to the ring's stroke weight.
    if (this._isSleeping || !this._metalHands) {
      dc.setColor(color, Graphics.COLOR_TRANSPARENT);
      this.handRect(dc, cx, cy, dx, dy, px, py, innerR, bodyEnd, hw, 2.5);
    } else {
      var dark = this.scaleColor(color, 0.45);
      var bright = this.lerpColor(color, 0xffffff, 0.3);
      var bands = 5;
      for (var i = 0; i < bands; i++) {
        var t = i / (bands - 1.0);
        var s = 1.0 - 0.85 * t;
        dc.setColor(this.lerpColor(dark, bright, t), Graphics.COLOR_TRANSPARENT);
        this.handRect(dc, cx, cy, dx, dy, px, py, innerR, bodyEnd, hw * s, 2.5 * s);
      }
    }
    // Open-ring tip stays solid accent.
    dc.setColor(color, Graphics.COLOR_TRANSPARENT);
    dc.setPenWidth(3);
    dc.drawCircle(rcx, rcy, ringR);
  }

  // Tapered amber lance narrowing to a sharp point, a silhouette distinct from the hour
  // hand's open ring.
  drawMinuteHand(dc, cx, cy, angle, innerR, length, penWidth, color) {
    var sin = Math.sin(angle);
    var cos = Math.cos(angle);
    var dx = sin;
    var dy = -cos;
    var px = cos;
    var py = sin;
    var hw = penWidth / 2.0;
    var shoulder = length * 0.90;
    dc.setColor(0x808080, Graphics.COLOR_TRANSPARENT);
    this.lancePoly(dc, cx, cy, dx, dy, px, py, innerR - 1.0, shoulder, length + 1.5, hw + 1.0);
    if (this._isSleeping || !this._metalHands) {
      dc.setColor(color, Graphics.COLOR_TRANSPARENT);
      this.lancePoly(dc, cx, cy, dx, dy, px, py, innerR, shoulder, length, hw);
      return;
    }
    // Nested lances from full width (dark) to a thin centre (bright): a cylindrical
    // highlight. The bright tip falls out since every band tapers to the same point.
    var dark = this.scaleColor(color, 0.45);
    var bright = this.lerpColor(color, 0xffffff, 0.3);
    var bands = 5;
    for (var i = 0; i < bands; i++) {
      var t = i / (bands - 1.0);
      dc.setColor(this.lerpColor(dark, bright, t), Graphics.COLOR_TRANSPARENT);
      this.lancePoly(dc, cx, cy, dx, dy, px, py, innerR, shoulder, length, hw * (1.0 - 0.85 * t));
    }
  }

  // Tapered quad along a hand: radius r0..r1, half-width hw0 inner to hw1 outer.
  handRect(dc, cx, cy, dx, dy, px, py, r0, r1, hw0, hw1) {
    var ax = cx + r0 * dx;
    var ay = cy + r0 * dy;
    var bx = cx + r1 * dx;
    var by = cy + r1 * dy;
    dc.fillPolygon([
      [Math.trunc(ax + px * hw0), Math.trunc(ay + py * hw0)],
      [Math.trunc(bx + px * hw1), Math.trunc(by + py * hw1)],
      [Math.trunc(bx - px * hw1), Math.trunc(by - py * hw1)],
      [Math.trunc(ax - px * hw0), Math.trunc(ay - py * hw0)],
    ]);
  }

  scaleColor(c, f) {
    var r = Math.trunc(((c >> 16) & 0xff) * f);
    var g = Math.trunc(((c >> 8) & 0xff) * f);
    var b = Math.trunc((c & 0xff) * f);
    return (r << 16) | (g << 8) | b;
  }

  lerpColor(ca, cb, t) {
    var r = Math.trunc(((ca >> 16) & 0xff) + (((cb >> 16) & 0xff) - ((ca >> 16) & 0xff)) * t);
    var g = Math.trunc(((ca >> 8) & 0xff) + (((cb >> 8) & 0xff) - ((ca >> 8) & 0xff)) * t);
    var b = Math.trunc((ca & 0xff) + ((cb & 0xff) - (ca & 0xff)) * t);
    return (r << 16) | (g << 8) | b;
  }

  // 5-point lance: flat base (half-width hw) from r0 to the shoulder rs, then converging to
  // a point at the tip rt.
  lancePoly(dc, cx, cy, dx, dy, px, py, r0, rs, rt, hw) {
    var a0x = cx + r0 * dx;
    var a0y = cy + r0 * dy;
    var sx = cx + rs * dx;
    var sy = cy + rs * dy;
    var tx = cx + rt * dx;
    var ty = cy + rt * dy;
    dc.fillPolygon([
      [Math.trunc(a0x + px * hw), Math.trunc(a0y + py * hw)],
      [Math.trunc(sx + px * hw), Math.trunc(sy + py * hw)],
      [Math.trunc(tx), Math.trunc(ty)],
      [Math.trunc(sx - px * hw), Math.trunc(sy - py * hw)],
      [Math.trunc(a0x - px * hw), Math.trunc(a0y - py * hw)],
    ]);
  }
}
