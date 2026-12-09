import Toybox.Activity;
import Toybox.ActivityMonitor;
import Toybox.Application;
import Toybox.Complications;
import Toybox.Graphics;
import Toybox.Position;
import Toybox.Lang;
import Toybox.Math;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;
import Toybox.WatchUi;
import Toybox.Weather;

//! A simple analog watchface: quarter-hour ticks, hour/minute/second hands, a
//! center hub, four cardinal data fields and four diagonal radial fields.
//!   up = body/movement (complication)   down = body/movement (complication)
//!   left = weather + temperature   right = time + date
//!   NE = energy (compl)  SE = height (compl)  SW = timezone  NW = time/pos (compl)
//!
//! In always-on (low-power) mode the OS dims the panel and pixel-shifts for
//! burn-in, so we keep full colours. We only drop the elements that add lit
//! pixels with no benefit at a glance: the filled heart and the second hand.
class AnalogView extends WatchUi.WatchFace {

    private const DAYLIGHT_COLOR = 0xFFAA00; // default amber accent
    // Accent colour: drives the hands, the day/night daylight arc, and the
    // current-time pointer. Defaults to amber; user-selectable via the native
    // watch-face editor (fenix 8+, API 5.1.0); falls back to amber elsewhere.
    private var _accentColor as Number = DAYLIGHT_COLOR;
    private var _configTried as Boolean = false;

    // SW radial timezone, set by the `tz` app-setting. _tzStyle indexes these
    // tables (tz value N -> index N). Fixed UTC offsets in hours; DST via TZ_DST.
    private var _tzStyle as Number = 0;
    // SW world-clock hidden (tz app-setting == -2). SW is not a complication slot,
    // so it has its own off flag rather than living in _compOff.
    private var _swOff as Boolean = false;
    private const TZ_OFFSET = [0.0, 0.0, 1.0, 3.5, 4.0, 5.5, 9.0, 10.0, -5.0, -8.0,
        -6.0, -3.0, 3.0, 8.0, 7.0, 12.0, -10.0,
        -11.0, -9.0, -7.0, -4.0, -1.0, 2.0, 5.0, 6.0, 9.5, 11.0,
        1.0, -5.0, -6.0, -7.0, -8.0]; // standard-time hours (last 5 are generic region labels)
    private const TZ_LABEL = ["UTC", "LON", "STO", "TEH", "DXB", "IND", "TYO", "SYD", "NYC", "LAX",
        "CHI", "SAO", "MOW", "SHA", "BKK", "AKL", "HNL",
        "PPG", "ANC", "DEN", "HFX", "AZO", "ATH", "KHI", "DAC", "ADL", "NOU",
        "CET", "EST", "CST", "MST", "PST"];
    // DST rule per zone: 0 none, 1 EU, 2 US, 3 AU, 4 NZ. (Tehran/Brazil/Moscow/
    // China have no DST; Tehran abolished it in 2022, Brazil in 2019.) US also covers
    // Canada (Anchorage/Denver/Halifax); EU covers Azores/Athens; AU covers Adelaide.
    private const TZ_DST = [0, 1, 1, 0, 0, 0, 0, 3, 2, 2,
        2, 0, 0, 0, 0, 4, 0,
        0, 2, 2, 2, 1, 1, 0, 0, 3, 0,
        1, 2, 2, 2, 2];

    // Configurable complication slots, set via the `compSE..compE` app-settings
    // (compTypeFromCode). _compVal caches each raw value string (refreshed by the
    // change callback); "" -> built-in fallback. _compOff[slot] hides the field.
    private const SLOT_SE = 0; // height
    private const SLOT_NE = 1; // energy
    private const SLOT_N = 2;  // body/movement (up)
    private const SLOT_S = 3;  // body/movement (down)
    private const SLOT_NW = 4; // time/position
    private const SLOT_W = 5;  // left field: weather composite by default, else a complication
    private const SLOT_E = 6;  // right field: date+time composite by default, else a complication
    private const SLOT_COUNT = 7;
    // Special-mode sentinel codes (compX setting values >19, gated by flags rather
    // than a Complications type). The settings.xml listEntry values must match these.
    private const MODE_PERSIAN = 100;  // Persian Solar (E, S)
    private const MODE_TEXT = 101;     // Show Text (N)
    private const MODE_WEATHER = 102;  // Weather inline (N, S)
    private const MODE_DATEWD = 103;   // Date + Weekday (E)
    private const MODE_STEPSHR = 104;  // Steps + HR (W)
    private var _compId as Lang.Array = new [SLOT_COUNT];
    private var _compVal as Lang.Array = ["", "", "", "", "", "", ""];
    // Per-slot "off" marker: the field is hidden entirely (no value, no fallback,
    // no composite). Distinct from _compId == null, which means "use the default".
    private var _compOff as Lang.Array = [false, false, false, false, false, false, false];
    private var _compCbRegistered as Boolean = false;

    // Data colour for the cardinal (N/E/S/W) field readouts and weather glyphs.
    // Defaults to light gray; user-selectable via the editor's data-colour picker.
    private var _dataColor as Number = 0xAAAAAA; // = light gray (COLOR_LT_GRAY)
    // Moon above-horizon arc colour (default light gray); _moonArcHidden = the
    // "transparent" setting -> the arc is not drawn at all.
    private var _moonArcColor as Number = 0xAAAAAA;
    private var _moonArcHidden as Boolean = false;
    // Which bitmap is baked as the "moon": 0 moon (default), 1 cat, 2 fox,
    // 3 polar bear, 4 seal. Phase shading + sky rotation still apply, so the
    // animals also show "phases".
    private var _moonImage as Number = 0;
    // E field "Persian Solar" mode (compE sentinel 100): Jalali date + Tehran time.
    private var _ePersian as Boolean = false;
    // E field "Date + Weekday" mode (compE sentinel 103): date over 3-letter weekday.
    private var _eDateWeekday as Boolean = false;
    // S field "Persian Solar" (compS sentinel 100): same, but both rows small font.
    private var _sPersian as Boolean = false;
    // N field "Show text" mode (compN sentinel 101): draws the `text` setting,
    // no heart icon or label. _text is the user's string.
    private var _nText as Boolean = false;
    private var _text as String = "";
    // N/S "Weather" mode (compN/compS sentinel 102): inline weather icon + temp on
    // one line, no barb/label. Per-slot (only N/S are ever set true).
    private var _compWeather as Lang.Array = [false, false, false, false, false, false, false];
    // "Skip labels" (skipLabels setting): drop the dark-grey label on a W/E
    // complication and put the lone value on the watch's horizontal midline.
    private var _skipLabels as Boolean = false;
    // W field "Steps + HR" mode (compW sentinel 104): two lines, each value
    // prefixed by a small icon (footprints / heart).
    private var _wStepsHr as Boolean = false;
    // Second-tick track (secTickColor setting; -2 = none/off, -1 = default = dark grey on;
    // the SHIPPED property default is -2/off). 48 short minor ticks + 12 longer U-shaped
    // 5-min marks, baked into the radial cache. Geometry precomputed once.
    private var _secTickColor as Number = 0x777777; // code default for the -1 option; applyProperties overrides
    private var _secTickHidden as Boolean = false;
    // 5-second U marks (secMajorColor): -1 follows the 1-second ticks (colour and
    // hidden state), -2 = off, else a colour.
    private var _secMajorColor as Number = 0x777777;
    private var _secMajorHidden as Boolean = false;
    private var _secTickAod as Boolean = true; // secTickAod: keep the tick track in low power (default on)
    // Colour of the four diagonal radial texts (radialColor setting; default dark grey).
    private const RADIAL_COLOR_DEFAULT = 0x555555; // = COLOR_DK_GRAY
    private var _radialColor as Number = 0x555555;
    // Background pattern (bgPattern/bgColor/bgBrightness): a pre-rendered greyscale
    // level-line image per dial size (resources-backdrop/, make backdrop), tinted at draw
    // time. 0 = none, 1 flow lines, 3 contours (2 was rings, removed). AOD-dropped.
    private var _bgPattern as Number = 0;
    private var _bgTint as Number = 0;          // bgColor scaled by the brightness level
    private var _bgRes as WatchUi.BitmapResource or Null = null;
    private const BG_COLOR_DEFAULT = 0x3558B8;  // diver navy
    // With ticks shown, the tick track sits at the very edge and all other
    // content (arcs, labels, fields, hands, moon, fonts) is drawn at CONTENT_SHRINK of the
    // dial radius, so the gradient arcs sit inside the ticks. _contentScale is 1.0 otherwise.
    private var _contentScale as Float = 1.0;
    private const CONTENT_SHRINK = 0.94;
    private var _secMinor as Lang.Array or Null = null; // 48 short tick lines [x1,y1,x2,y2]
    private var _secMajor as Lang.Array or Null = null; // 12 U marks [cx,cy,w,s,e,e1x,e1y,i1x,i1y,e2x,e2y,i2x,i2y]
    // Radial gradient arcs on/off (radialGradient setting, default on).
    private var _gradientOn as Boolean = true;
    // "Small values" (smallValuesN/E/S/W settings): per-field toggle to draw that
    // cardinal/side field's value in the 0.8x vector font (_labelFont) instead of its
    // normal bitmap font. Off == exactly as before. Resolved per slot via smallForSlot().
    private var _smallValuesN as Boolean = false;
    private var _smallValuesS as Boolean = false;
    private var _smallValuesE as Boolean = false;
    private var _smallValuesW as Boolean = false;
    // "Metal hands" (metalHands setting, default off): give the accent-coloured hands a
    // cylindrical gradient via nested polys (dark edges -> bright centre). Solid when off
    // or asleep.
    private var _metalHands as Boolean = false;
    // "N/S markers" (nsMarkers setting, default on): small compass triangles on the
    // day/night ring at the sun's meridian crossing (daylight-arc midpoint) and its
    // opposite -- filled = south, outline = north (hemisphere-flipped). AOD-dropped.
    private var _nsMarkers as Boolean = true;
    private const RING_R_FRAC = 0.27;      // day/night ring radius (and hand inner clip) as a fraction of dial radius
    // Font sizing reference = MARQ 2 (the device the layout was tuned on): dial radius
    // 195 px (390/2), getFontHeight(FONT_XTINY)=29, FONT_TINY=39. All text is sized
    // proportionally to the live radius off these, so a device whose bitmap fonts are
    // disproportionately large (e.g. fenix 8: scalable TTF, xtiny renders 34) matches
    // MARQ 2's proportions instead. Rendered via vector fonts; bitmap fallback when a
    // scalable face isn't available. See agent_docs (font research).
    private const REF_RADIUS = 195.0;
    private const REF_XTINY = 29.0;
    private const REF_TINY = 39.0;
    private const MOON_TILT_OFFSET = 0.0; // 0 deg (was -90): align baked moon orientation with the sky

    private var _isSleeping as Boolean = false;
    // Cadence-based recovery of a stuck _isSleeping. There is no API to query power
    // mode (DeviceSettings has no flag, WatchFace has no query), and a dropped
    // onExitSleep (a known AMOLED/fenix quirk) otherwise strands the face in the
    // low-power draw forever. We infer the real mode from onUpdate frequency: ~1 Hz
    // awake vs once/min asleep. Two recovery paths (see onUpdate):
    //   - Slow path (always-on / AOD wake): a *continuous* fast stream that lasts
    //     RECOVER_MS, longer than the ~1.5 s low-power burst, so a burst can't trip it.
    //   - Fast path (non-AOD gesture wake): the screen is dark while asleep, so NO
    //     onUpdate fires until the wake -- a fast frame after >= SILENCE_MS of silence
    //     is therefore a real wake, recovered on the *first* frame (the slow path can't,
    //     because a non-AOD wake is only ~3 s, shorter than RECOVER_MS). This first-frame
    //     wake is *tentative*: if the stream then dies like a burst instead of continuing
    //     like a wake (i.e. an anomalous AOD gap > SILENCE_MS, not a real wake), it
    //     reverts, bounding a misfire to one ~1.5 s burst rather than a permanent
    //     stuck-awake. A wake that outlasts CONFIRM_MS is locked in.
    private const SILENCE_MS = 90000;  // gap above the ~60 s AOD burst cycle => screen was off => real wake
    private const CONFIRM_MS = 2500;   // fast stream beyond a burst's ~1.5 s lifetime => lock the tentative wake in
    private const RECOVER_MS = 5000;   // continuous fast run that clears a stuck flag with no preceding silence
    private var _lastUpdateMs as Number = -1;    // System.getTimer() at last onUpdate (-1 = none yet)
    private var _fastRunStartMs as Number = -1;  // start of the current run of fast (<30 s) intervals (-1 = none)
    private var _tentativeWake as Boolean = false; // woke on a post-silence frame, not yet confirmed by a lasting stream
    // System.getDisplayMode() (API 5.0.0, every targeted device) reports the real power
    // mode, so where it exists it replaces the cadence guess above: a dropped
    // onExitSleep/onEnterSleep is corrected on the next onUpdate. For MODE_GRACE_MS after
    // a sleep callback the callback wins, because the mode can lag the callback by a
    // frame (a stale HIGH_POWER on the frame after onEnterSleep would otherwise leave the
    // full awake draw on screen until the next once-a-minute update).
    private const MODE_GRACE_MS = 3000;
    private var _sleepCbMs as Number = -1;       // System.getTimer() at the last onEnterSleep/onExitSleep (-1 = none)
    // One-shot: defer the next moon bake off a wake/cold frame (the bake is heavy and
    // can overrun the wake power budget, throttling the device back to low power -- the
    // symptom seen just after install). Default true so the first paint defers.
    private var _deferBake as Boolean = true;
    private var _vectorFont as Graphics.VectorFont or Null = null;
    private var _labelFont as Graphics.VectorFont or Null = null; // tiny N/S field labels (proportional, ~0.8x xtiny)
    private var _valueFont as Graphics.VectorFont or Null = null; // proportional FONT_TINY role (cardinal/side values)
    private var _xtinyFont as Graphics.VectorFont or Null = null; // proportional FONT_XTINY role
    private var _vectorFontTried as Boolean = false;
    private var _moon as WatchUi.BitmapResource or Null = null;
    private var _moonBuf as Graphics.BufferedBitmapReference or Null = null;
    private var _moonBucket as Number = -1;   // hour bucket the buffer was baked for
    // Moonrise/moonset (local hours), recomputed hourly. _mrsState: 0 normal,
    // 1 up all day, 2 down all day, 3 no location.
    private var _mrsRise as Float = 0.0;
    private var _mrsSet as Float = 0.0;
    private var _mrsState as Number = 3;
    private var _mrsBucket as Number = -1;
    // Moon-sun elongation (RA difference) in radians, normalized to [-pi,pi], recomputed
    // hourly. Drives the moon position dot: its gap to the now-pointer is this elongation.
    // Computed from RA (smooth) rather than the transit-time difference, which jumped ~50 min
    // when the nearest-transit reference flipped at the moon's anti-transit.
    private var _moonElongRad as Float = 0.0;
    // Observer hemisphere, cached once a location is known (never changes).
    private var _southern as Boolean = false;
    private var _southernKnown as Boolean = false;

    // Precomputed constant geometry (built once, reused every frame).
    private var _heartHx as Lang.Array or Null = null; // parametric heart curve x
    private var _heartHy as Lang.Array or Null = null; // ...and y (recentre baked in)
    private var _tickSin as Lang.Array or Null = null;  // 24-hour ring tick sin/cos
    private var _tickCos as Lang.Array or Null = null;
    private var _gradArcs as Lang.Array or Null = null; // cached gradient-arc colour steps
    private var _gradCx as Number = 0;                  // centre/radius the steps were built for
    private var _gradCy as Number = 0;
    private var _gradR as Number = 0;
    // Cached radial labels: rendered once into a graphics-pool buffer (NOT the
    // 128 KB heap) and re-rendered only when the field text changes, so the
    // expensive per-glyph drawRadialText runs ~once/min instead of every frame.
    private var _radBuf as Graphics.BufferedBitmapReference or Null = null;
    private var _radKey as String or Null = null;

    function initialize() {
        WatchFace.initialize();
    }

    //! Redraw the whole face. Called once per second when awake and once per
    //! minute in low-power (sleep) mode.
    function onUpdate(dc as Graphics.Dc) as Void {
        // Recover from a stuck sleep flag (a dropped onExitSleep leaves the face in the
        // low-power draw forever; there is no API to query power mode). Infer the real
        // mode from the onUpdate stream -- see the two-path note by _isSleeping. A long
        // gap (or a negative delta from a timer wrap) breaks the fast run. (Measured in
        // the sim: awake ~2 Hz; low-power burst ~1.5 s of a few updates then a ~58 s gap.)
        var nowMs = System.getTimer();
        if (System has :getDisplayMode) {
            // Authoritative: ask the system. Outside the post-callback grace window the
            // display mode overrides the flag in both directions.
            var sinceCb = (_sleepCbMs >= 0) ? (nowMs - _sleepCbMs) : MODE_GRACE_MS;
            if (sinceCb < 0 || sinceCb >= MODE_GRACE_MS) {
                var lowPower = System.getDisplayMode() != System.DISPLAY_MODE_HIGH_POWER;
                if (lowPower != _isSleeping) {
                    _isSleeping = lowPower;
                    if (!lowPower) {
                        _deferBake = true;  // keep the now-needed moon bake off this recovery frame
                    }
                }
            }
            _lastUpdateMs = nowMs;
        } else {
            var dms = (_lastUpdateMs >= 0) ? (nowMs - _lastUpdateMs) : -1;
            if (dms >= 0 && dms < 30000) {
                if (_fastRunStartMs < 0) {  // run starts at the earlier of the two frames
                    _fastRunStartMs = _lastUpdateMs;
                }
            } else {
                _fastRunStartMs = -1;
            }
            _lastUpdateMs = nowMs;
            if (dms >= SILENCE_MS) {
                // Fast path: a frame after long silence. The screen was off (non-AOD sleep
                // emits no onUpdate), so this is a real gesture wake -- recover immediately,
                // tentatively (revert below if the stream turns out to be an AOD burst).
                if (_isSleeping) {
                    _isSleeping = false;
                    _deferBake = true;       // keep the now-needed moon bake off this recovery frame
                    _tentativeWake = true;
                    _fastRunStartMs = nowMs;  // time the continued stream toward confirmation
                } else if (_tentativeWake) {
                    _fastRunStartMs = nowMs;  // a fresh wake mid-tentative: restart the confirm clock
                }
            } else if (_tentativeWake) {
                if (dms >= 0 && dms < 30000) {
                    if (_fastRunStartMs >= 0 && (nowMs - _fastRunStartMs) >= CONFIRM_MS) {
                        _tentativeWake = false;  // outlasted an AOD burst -> a real wake, lock it in
                    }
                } else {
                    _isSleeping = true;          // stream broke before confirming -> it was a burst, not a wake
                    _tentativeWake = false;
                    _fastRunStartMs = -1;
                }
            } else if (_isSleeping && _fastRunStartMs >= 0 && (nowMs - _fastRunStartMs) >= RECOVER_MS) {
                // Slow path: a continuous fast stream with no preceding silence -- a dropped
                // onExitSleep on an always-on (AOD) wake, where the stream outlasts a burst.
                _isSleeping = false;
                _deferBake = true;  // keep the now-needed moon bake off this recovery frame
                _fastRunStartMs = -1;
            }
        }

        var width = dc.getWidth();
        var height = dc.getHeight();
        var cx = width / 2;
        var cy = height / 2;
        var fullR = (width < height ? width : height) / 2;

        // Clear background.
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_BLACK);
        dc.clear();

        ensureConfig();       // first: it sets _contentScale, which sizes the fonts
        ensureVectorFont(dc);
        // Content radius; only the second-tick track uses the full dial (fullR).
        var radius = (_contentScale < 1.0) ? (fullR * _contentScale).toNumber() : fullR;
        if (!_isSleeping && _bgPattern > 0) {
            drawBackdrop(dc);
        }
        // Moon first: its bitmap's black corners would otherwise clip the
        // day/night arc, so the arc is drawn on top.
        if (!_isSleeping) {
            drawMoon(dc, cx, cy, (radius * 0.20).toNumber(), moonPhase());
            drawMoonArc(dc, cx, cy, radius);
        }
        drawDayNightArc(dc, cx, cy, radius);
        drawDataFields(dc, cx, cy, radius);
        drawRadialFields(dc, cx, cy, radius, fullR);

        var clock = System.getClockTime();
        var hour = clock.hour % 12;
        var minute = clock.min;
        var second = clock.sec;

        var twoPi = Math.PI * 2.0;
        // Include the finer units so both hands creep smoothly rather than snap.
        var hourAngle = (hour + minute / 60.0 + second / 3600.0) / 12.0 * twoPi;
        var minuteAngle = (minute + second / 60.0) / 60.0 * twoPi;

        // Hands are clipped a fixed gap outside the day/night ring, so they
        // track the ring radius (no inner part/tail).
        var innerR = radius * (RING_R_FRAC + 0.06);

        // Hour hand: tapered amber baton ending in an open ring (skeleton) tip.
        drawHourHand(dc, cx, cy, hourAngle, innerR, radius * 0.50, 9, _accentColor);

        // Minute hand: tapered amber lance converging to a sharp point.
        drawMinuteHand(dc, cx, cy, minuteAngle, innerR, radius * 0.80, 7, _accentColor);

        // Second hand: white with an accent-coloured tip (skipped in low power).
        if (!_isSleeping) {
            drawSecondHand(dc, cx, cy, second / 60.0 * twoPi, innerR, radius * 0.96);
        }

        // Thin black cut where the hour/minute hands cross the outer ring.
        if (!_isSleeping) {
            var rc = radius * 0.38;
            drawHandCut(dc, cx, cy, hourAngle, rc, 6.0);
            drawHandCut(dc, cx, cy, minuteAngle, rc, 5.0);
            // drawHandCut(dc, cx, cy, second / 60.0 * twoPi, rc, 5.0);
        }
    }

    //! Draw a thin black mark across a hand at radius rc (cuts the hand at the
    //! outer ring). halfWidth spans the hand's full width.
    private function drawHandCut(dc as Graphics.Dc, cx as Number, cy as Number,
            angle as Float, rc as Float, halfWidth as Float) as Void {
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

    //! Fraction through the synodic month: 0 = new, 0.5 = full, ~1 = new again.
    private function moonPhase() as Float {
        var newMoon = 947182440;  // 2000-01-06 18:14 UTC, seconds since epoch
        var synodic = 2551443;    // 29.53059 days in seconds
        var into = (Time.now().value() - newMoon) % synodic;
        if (into < 0) {
            into += synodic;
        }
        return into.toFloat() / synodic.toFloat();
    }

    //! Draw the moon. The phase shading AND the sky-inclination rotation are
    //! baked into a buffer once per hour; every frame is just a plain blit (no
    //! per-frame ephemeris or rotation -- keeps the 1 Hz redraw cheap).
    private function drawMoon(dc as Graphics.Dc, cx as Number, cy as Number, r as Number, phase as Float) as Void {
        var bucket = (Time.now().value() / 3600).toNumber(); // re-bake hourly
        var buf = (_moonBuf != null) ? _moonBuf.get() : null;
        var needsBake = (buf == null) || (bucket != _moonBucket);
        if (needsBake && _deferBake) {
            // Keep the heavy bake off the first frame after a wake / cold start: draw
            // the existing buffer if we have one (hourly re-bake -- 1 frame stale is
            // invisible), or nothing this frame (cold start / purge: no buffer yet),
            // and bake on the next frame. One-shot, so at most one frame is deferred.
            _deferBake = false;
            WatchUi.requestUpdate();
            if (buf != null) {
                dc.drawBitmap(cx - r, cy - r, buf);
            }
            return;
        }
        if (needsBake) {
            _moonBucket = bucket;
            buf = bakeMoon(r, phase);
        }
        if (buf == null) {
            return;
        }
        dc.drawBitmap(cx - r, cy - r, buf); // rotation already baked in
    }

    //! Render the upright phase-shaded moon into a scratch buffer, then bake the
    //! sky-inclination rotation into the persistent display buffer. Runs hourly.
    private function bakeMoon(r as Number, phase as Float) as Graphics.BufferedBitmap or Null {
        if (_moon == null) {
            var rid = Rez.Drawables.Moon;
            if (_moonImage == 1) {
                rid = Rez.Drawables.Cat;
            } else if (_moonImage == 2) {
                rid = Rez.Drawables.Fox;
            } else if (_moonImage == 3) {
                rid = Rez.Drawables.Polarbear;
            } else if (_moonImage == 4) {
                rid = Rez.Drawables.Seal;
            }
            _moon = WatchUi.loadResource(rid) as WatchUi.BitmapResource;
        }
        var d = 2 * r;

        // 1. Upright phase-shaded moon in a scratch alpha buffer (alpha is needed
        //    for the soft-terminator overlay; this buffer is freed after baking).
        var tmpRef = Graphics.createBufferedBitmap({
            :width => d,
            :height => d,
            :alphaBlending => Graphics.ALPHA_BLENDING_FULL
        });
        var tmp = (tmpRef != null) ? tmpRef.get() : null;
        if (tmp == null) {
            return null;
        }
        var tdc = tmp.getDc();
        tdc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        tdc.clear();
        tdc.drawScaledBitmap(0, 0, d, d, _moon);

        var waxing = phase < 0.5;
        var cosp = Math.cos(2.0 * Math.PI * phase);
        var shadowSign = waxing ? -1.0 : 1.0;
        var maxA = 175;
        var band = r * 0.16;
        var steps = 6;
        var rampColors = new [steps];
        for (var j = 0; j < steps; j++) {
            rampColors[j] = Graphics.createColor((maxA * (j + 0.5) / steps).toNumber(), 0, 0, 0);
        }
        var deepColor = Graphics.createColor(maxA, 0, 0, 0);
        tdc.setPenWidth(1);
        for (var y = -r; y <= r; y++) {
            var hw = Math.sqrt((r * r - y * y).toFloat());
            if (hw < 1.0) {
                continue;
            }
            var termX = (waxing ? 1.0 : -1.0) * hw * cosp;
            var uRim = hw * (1.0 + cosp);
            if (uRim <= 0.0) {
                continue;
            }
            for (var j = 0; j < steps; j++) {
                var u0 = -band + 2.0 * band * j / steps;
                var u1 = -band + 2.0 * band * (j + 1) / steps;
                if (u1 > uRim) {
                    u1 = uRim;
                }
                if (u1 > u0) {
                    moonShadowLine(tdc, r, r + y, termX, shadowSign, u0, u1, hw, rampColors[j]);
                }
            }
            if (uRim > band) {
                moonShadowLine(tdc, r, r + y, termX, shadowSign, band, uRim, hw, deepColor);
            }
        }

        // 2. Bake the rotation into the persistent display buffer (opaque) so
        //    each frame only needs a plain drawBitmap.
        var disp = (_moonBuf != null) ? _moonBuf.get() : null;
        if (disp == null) {
            _moonBuf = Graphics.createBufferedBitmap({ :width => d, :height => d });
            disp = (_moonBuf != null) ? _moonBuf.get() : null;
        }
        if (disp == null) {
            return null;
        }
        var ddc = disp.getDc();
        ddc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        ddc.clear();
        // The baked image's lit side is fixed (left when waning, right when
        // waxing) -- a +/-90 deg baseline. moonTilt() is the true bright-limb PA
        // measured CCW from the zenith; rotate the image so its lit side lands
        // there. AffineTransform.rotate is CW, so tilt = baseline - moonTilt().
        // With no location (null) draw the upright textbook phase (no rotation):
        // the terminator stays vertical -- bright limb 90 deg CCW (left) when waning.
        var braw = moonTilt();
        var tilt = (braw == null)
            ? MOON_TILT_OFFSET
            : (waxing ? -Math.PI / 2.0 : Math.PI / 2.0) - (braw as Float) + MOON_TILT_OFFSET;
        var xform = new Graphics.AffineTransform();
        xform.translate(r.toFloat(), r.toFloat());
        xform.rotate(tilt);
        xform.translate(-r.toFloat(), -r.toFloat());
        ddc.drawBitmap2(0, 0, tmp, {
            :transform => xform,
            :filterMode => Graphics.FILTER_MODE_POINT
        });
        return disp;
    }

    //! Sky inclination of the moon (radians): bright-limb PA minus parallactic
    //! angle (Astro.brightLimbTilt) for the observer's location; null with no fix
    //! (the bake then draws the upright phase rather than a fake inclination).
    private function moonTilt() as Float or Null {
        var loc = observerLoc();
        if (loc == null) {
            return null;
        }
        var ll = loc.toRadians(); // [lat, lon] radians
        var rad = Math.PI / 180.0;
        var dd = Astro.daysSinceJ2000(Time.now().value());
        var ecl = (23.4393 - 3.563e-7 * dd) * rad;
        return Astro.brightLimbTilt(dd, ecl, ll[0].toFloat(), (ll[1] / rad).toFloat());
    }

    //! Moonrise/moonset as local clock hours: [rise, set, state, transit]
    //! (Astro.moonRiseSet, iterated ~few min). state 3 = no location.
    private function moonRiseSet() as Lang.Array {
        var loc = observerLoc();
        if (loc == null) {
            return [0.0, 0.0, 3, 0.0];
        }
        var ll = loc.toRadians();
        var rad = Math.PI / 180.0;
        return Astro.moonRiseSet(Astro.daysSinceJ2000(Time.now().value()),
            ll[0].toFloat(), (ll[1] / rad).toFloat(), System.getClockTime().timeZoneOffset);
    }

    //! Refresh the cached moonrise/set + moon-sun elongation once per hour bucket
    //! (idempotent). Used by the moon arc and the moon position dot.
    private function ensureMrs() as Void {
        var bucket = (Time.now().value() / 3600).toNumber();
        if (bucket != _mrsBucket) {
            _mrsBucket = bucket;
            var rs = moonRiseSet();
            _mrsRise = rs[0];
            _mrsSet = rs[1];
            _mrsState = rs[2];
            // Moon-sun elongation from RA (geocentric; no location needed), [-pi,pi].
            var rad = Math.PI / 180.0;
            var dd = Astro.daysSinceJ2000(Time.now().value());
            var ecl = (23.4393 - 3.563e-7 * dd) * rad;
            var e = (Astro.moonRaDec(dd, ecl)[0] as Float) - (Astro.sunRaDec(dd, ecl)[0] as Float);
            while (e > Math.PI) { e -= 2.0 * Math.PI; }
            while (e <= -Math.PI) { e += 2.0 * Math.PI; }
            _moonElongRad = e;
        }
    }


    //! Thin ring hugging the moon showing its above-horizon span (moonrise ->
    //! moonset). Recomputed hourly; interactive only. (The moon-vs-sun position dot is
    //! drawn at this radius by drawDayNightArc.)
    private function drawMoonArc(dc as Graphics.Dc, cx as Number, cy as Number, radius as Number) as Void {
        if (_moonArcHidden) {
            return; // "transparent" setting -> no arc
        }
        ensureMrs();
        if (_mrsState == 3 || _mrsState == 2) {
            return; // no location, or moon never up today -> no arc
        }
        var ar = (radius * 0.22).toNumber();
        dc.setPenWidth(3);
        dc.setColor(_moonArcColor, Graphics.COLOR_TRANSPARENT);
        if (_mrsState == 1) {
            dc.drawArc(cx, cy, ar, Graphics.ARC_CLOCKWISE, 0, 360); // up all day
        } else {
            dc.drawArc(cx, cy, ar, Graphics.ARC_CLOCKWISE,
                hourToArcDegrees(_mrsRise), hourToArcDegrees(_mrsSet));
        }
    }

    //! Draw one horizontal shadow segment ([u0,u1] mapped to x, clamped to the
    //! disc +/-1px) with the given (alpha) stroke colour.
    private function moonShadowLine(dc as Graphics.Dc, cx as Number, ry as Number,
            termX as Float, shadowSign as Float, u0 as Float, u1 as Float, hw as Float, color as Number) as Void {
        var xa = termX + shadowSign * u0;
        var xb = termX + shadowSign * u1;
        var lo = (xa < xb) ? xa : xb;
        var hi = (xa < xb) ? xb : xa;
        if (lo < -hw - 1.0) {
            lo = -hw - 1.0;
        }
        if (hi > hw + 1.0) {
            hi = hw + 1.0;
        }
        if (hi <= lo) {
            return;
        }
        dc.setStroke(color);
        dc.drawLine(cx + lo, ry, cx + hi, ry);
    }

    //! Draw the quarter-hour markers only (12, 3, 6, 9).
    private function drawTicks(dc as Graphics.Dc, cx as Number, cy as Number, radius as Number) as Void {
        dc.setColor(_accentColor, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(4);
        var outer = radius - 2;
        var inner = radius - 16;
        for (var i = 0; i < 12; i += 3) {
            var angle = i / 12.0 * Math.PI * 2.0;
            var sin = Math.sin(angle);
            var cos = Math.cos(angle);
            dc.drawLine(
                cx + outer * sin, cy - outer * cos,
                cx + inner * sin, cy - inner * cos);
        }
    }

    //! Precompute the second-tick track: 48 short minor ticks (radial lines) at the
    //! non-5-min positions, and 12 longer U marks at the 5-min positions (a semicircle
    //! cap at the outer edge opening inward, plus two legs extending in). All near the edge.
    private function buildSecTicks(cx as Number, cy as Number, radius as Number) as Void {
        // Ticks are only drawn with the content shrunk (_contentScale < 1), so the track
        // sits at the very edge with short U marks and ends ~0.02*radius outside the
        // (shrunk) gradient arcs.
        var rEdge = radius - 1.0;
        var minorLen = radius * 0.03;
        var majorLen = radius * 0.06;
        var w = (radius * 0.022).toNumber();        // U cap radius / half-width
        var minor = new [48];
        var major = new [12];
        var mi = 0;
        for (var s = 0; s < 60; s++) {
            var aDeg = s * 6;
            var a = aDeg / 180.0 * Math.PI;
            var sn = Math.sin(a);
            var cs = Math.cos(a);
            if (s % 5 == 0) {
                var ct = rEdge - majorLen + w;       // cap centre radius (cap bulges inward)
                var ccx = (cx + ct * sn).toNumber();
                var ccy = (cy - ct * cs).toNumber();
                var outward = 90 - aDeg;             // drawArc deg of the outward radial
                var e1x = ccx + w * cs; var e1y = ccy + w * sn;   // cap ends (= arc ends, leg roots)
                var e2x = ccx - w * cs; var e2y = ccy - w * sn;
                var legLen = majorLen - w;
                major[s / 5] = [ccx, ccy, w, outward + 90, outward + 270, // inner half -> opens outward
                    e1x.toNumber(), e1y.toNumber(),
                    (e1x + legLen * sn).toNumber(), (e1y - legLen * cs).toNumber(),
                    e2x.toNumber(), e2y.toNumber(),
                    (e2x + legLen * sn).toNumber(), (e2y - legLen * cs).toNumber()];
            } else {
                var inr = rEdge - minorLen;
                minor[mi] = [(cx + rEdge * sn).toNumber(), (cy - rEdge * cs).toNumber(),
                    (cx + inr * sn).toNumber(), (cy - inr * cs).toNumber()];
                mi++;
            }
        }
        _secMinor = minor;
        _secMajor = major;
    }

    //! Blit the background pattern, tinted to the configured colour and brightness. The
    //! image is opaque (white lines on black), so it goes down right after the clear.
    //! Never resampled: each pattern ships at the exact dial size in two layouts, the
    //! normal one and a "T" one laid out for the shrunk content when ticks are shown.
    private function drawBackdrop(dc as Graphics.Dc) as Void {
        if (!(dc has :drawBitmap2)) {
            return;
        }
        if (_bgRes == null) {
            var shrunk = _contentScale < 1.0;
            var rid = shrunk ? Rez.Drawables.BgFlowT : Rez.Drawables.BgFlow;
            if (_bgPattern == 3) {
                rid = shrunk ? Rez.Drawables.BgContoursT : Rez.Drawables.BgContours;
            }
            _bgRes = WatchUi.loadResource(rid) as WatchUi.BitmapResource;
        }
        dc.drawBitmap2(0, 0, _bgRes, { :tintColor => _bgTint });
    }

    //! Draw the second-tick track into a dc (baked into the radial cache).
    private function drawSecTicks(dc as Graphics.Dc, cx as Number, cy as Number, radius as Number) as Void {
        if (_secMinor == null) {
            buildSecTicks(cx, cy, radius);
        }
        var minor = _secMinor as Lang.Array;
        var major = _secMajor as Lang.Array;
        dc.setPenWidth(2);
        if (!_secTickHidden) {
            dc.setColor(_secTickColor, Graphics.COLOR_TRANSPARENT);
            for (var i = 0; i < minor.size(); i++) {
                var m = minor[i] as Lang.Array;
                dc.drawLine(m[0], m[1], m[2], m[3]);
            }
        }
        if (_secMajorHidden) {
            return;
        }
        dc.setColor(_secMajorColor, Graphics.COLOR_TRANSPARENT);
        for (var i = 0; i < major.size(); i++) {
            var u = major[i] as Lang.Array;
            dc.drawArc(u[0], u[1], u[2], Graphics.ARC_COUNTER_CLOCKWISE, u[3], u[4]);
            dc.drawLine(u[5], u[6], u[7], u[8]);
            dc.drawLine(u[9], u[10], u[11], u[12]);
        }
    }

    //! Lazily create a scalable vector font for radial text (needed by
    //! drawRadialText). Returns null on devices without a matching face.
    private function ensureVectorFont(dc as Graphics.Dc) as Void {
        if (_vectorFontTried) {
            return;
        }
        _vectorFontTried = true;
        if (Graphics has :getVectorFont) {
            // Per-device face availability varies: MARQ2/fenix/FR965/epix ship
            // RobotoCondensed*; venu3 only has Roboto-Regular. List several so a
            // match is found on each target (null → bitmap fallback).
            var faces = ["RobotoCondensedBold", "RobotoCondensedRegular", "RobotoCondensed",
                "Swiss721Bold", "Swiss721Regular", "RobotoRegular"];
            // Sizes are a fraction of the dial radius, calibrated to MARQ 2 (REF_*), so
            // text keeps the same proportion on every device regardless of that device's
            // bitmap-font sizes. Each font falls back to the device bitmap font (in
            // roleFont/vfont) if the scalable face isn't available.
            var w = dc.getWidth();
            var h = dc.getHeight();
            var radius = (w < h ? w : h) / 2;
            var scale = radius * _contentScale / REF_RADIUS;
            var xtinyPx = (REF_XTINY * scale).toNumber();
            var tinyPx = (REF_TINY * scale).toNumber();
            _vectorFont = Graphics.getVectorFont({ :face => faces, :size => (xtinyPx * 1.15).toNumber() }); // radial fields
            _labelFont = Graphics.getVectorFont({ :face => faces, :size => (xtinyPx * 0.8).toNumber() });   // N/S labels + small values
            _xtinyFont = Graphics.getVectorFont({ :face => faces, :size => xtinyPx });
            _valueFont = Graphics.getVectorFont({ :face => faces, :size => tinyPx });
        }
    }

    //! Read accent colour and timezone style from the native watch-face editor
    //! (devices with the watch-face configuration API, API 5.1.0). getSettings is
    //! null on devices without the editor (e.g. MARQ 2) -> keep the defaults.
    private function ensureConfig() as Void {
        if (_configTried) {
            return;
        }
        _configTried = true;
        applyProperties(); // sets code defaults + Garmin Connect overrides; subscribes.
    }

    //! Code defaults for the complication slots, re-established at the top of every
    //! applyProperties so a "Default"/"Weather"/"Time" setting reverts live (not only
    //! on restart). SE floors, NE intensity, N HR, S steps, NW sunset; W/E null = composite.
    private function setCompDefaults() as Void {
        if (Toybox has :Complications) {
            _compId[SLOT_SE] = new Complications.Id(Complications.COMPLICATION_TYPE_FLOORS_CLIMBED);
            _compId[SLOT_NE] = new Complications.Id(Complications.COMPLICATION_TYPE_INTENSITY_MINUTES);
            _compId[SLOT_N] = new Complications.Id(Complications.COMPLICATION_TYPE_HEART_RATE);
            _compId[SLOT_S] = new Complications.Id(Complications.COMPLICATION_TYPE_STEPS);
            _compId[SLOT_NW] = new Complications.Id(Complications.COMPLICATION_TYPE_SUNSET);
            _compId[SLOT_W] = null;
            _compId[SLOT_E] = null;
        }
        for (var i = 0; i < SLOT_COUNT; i++) {
            _compOff[i] = false;
        }
    }

    //! Apply Connect IQ app settings (Garmin Connect / sim editor) on top of the
    //! native watch-face-config values, then (re)subscribe. Reuses the same state
    //! the native editor drives. Sentinel values (-1 colour/tz, 0 complication)
    //! mean "unset" -> leave the native value. Safe to call repeatedly.
    function applyProperties() as Void {
        var prevMoonImage = _moonImage;
        // Reset to code defaults, then let Garmin Connect settings override -- so a
        // "Default"/"Weather"/"Time"/-1 selection reverts live, not just on restart.
        _accentColor = DAYLIGHT_COLOR;
        _dataColor = 0xAAAAAA;
        _moonArcColor = 0xAAAAAA;
        _moonArcHidden = false;
        _moonImage = 0;
        _ePersian = false;
        _eDateWeekday = false;
        _wStepsHr = false;
        _sPersian = false;
        _nText = false;
        _text = "";
        _compWeather[SLOT_N] = false;
        _compWeather[SLOT_S] = false;
        _tzStyle = 0;
        _swOff = false;
        _skipLabels = false;
        _secTickHidden = false;
        _secTickColor = 0x777777;
        _secMajorHidden = false;
        _secMajorColor = 0x777777;
        _secTickAod = true;
        _radialColor = RADIAL_COLOR_DEFAULT;
        _bgPattern = 0;
        _bgTint = 0;
        _bgRes = null;  // reloaded on the next awake frame
        _gradientOn = true;
        _smallValuesN = false;
        _smallValuesS = false;
        _smallValuesE = false;
        _smallValuesW = false;
        _metalHands = false;
        _nsMarkers = true;
        setCompDefaults();
        if (Toybox.Application has :Properties) {
            try {
                var ac = Application.Properties.getValue("accentColor");
                if (ac != null && (ac as Number) != -1) {
                    _accentColor = ac as Number;
                }
                var dc = Application.Properties.getValue("dataColor");
                if (dc != null && (dc as Number) != -1) {
                    _dataColor = dc as Number;
                }
                var mac = Application.Properties.getValue("moonArcColor");
                if (mac != null) {
                    var mv = mac as Number;
                    if (mv == -2) {        // -2 = transparent (hide the arc)
                        _moonArcHidden = true;
                    } else if (mv != -1) { // -1 = default (light gray); else a colour
                        _moonArcColor = mv;
                    }
                }
                var mi = Application.Properties.getValue("moonImage");
                if (mi != null && (mi as Number) >= 0 && (mi as Number) <= 4) {
                    _moonImage = mi as Number; // 0 moon, 1 cat, 2 fox, 3 polarbear, 4 seal
                }
                var tz = Application.Properties.getValue("tz");
                if (tz != null) {
                    var tzc = tz as Number;
                    _swOff = (tzc == -2);          // -2 = hide the SW world clock
                    if (tzc != -1 && tzc != -2) {  // -1 = unset (leave native style)
                        _tzStyle = tzc;
                    }
                }
                var tx = Application.Properties.getValue("text");
                if (tx != null) {
                    _text = tx as String;
                }
                var sl = Application.Properties.getValue("skipLabels");
                if (sl != null) {
                    _skipLabels = sl as Boolean;
                }
                var stc = Application.Properties.getValue("secTickColor");
                if (stc != null) {
                    var sv = stc as Number;
                    if (sv == -2) {            // -2 = none/off
                        _secTickHidden = true;
                    } else if (sv != -1) {    // -1 = default (keep dark grey); else a colour
                        _secTickColor = sv;
                    }
                }
                var smc = Application.Properties.getValue("secMajorColor");
                var smv = (smc != null) ? (smc as Number) : -1;
                if (smv == -2) {
                    _secMajorHidden = true;
                } else if (smv == -1) {        // follow the 1-second ticks
                    _secMajorHidden = _secTickHidden;
                    _secMajorColor = _secTickColor;
                } else {
                    _secMajorColor = smv;
                }
                var sta = Application.Properties.getValue("secTickAod");
                if (sta != null) {
                    _secTickAod = sta as Boolean;
                }
                var rc = Application.Properties.getValue("radialColor");
                if (rc != null && (rc as Number) != -1) {
                    _radialColor = rc as Number;
                }
                var rg = Application.Properties.getValue("radialGradient");
                if (rg != null) {
                    _gradientOn = rg as Boolean;
                }
                var svN = Application.Properties.getValue("smallValuesN");
                if (svN != null) {
                    _smallValuesN = svN as Boolean;
                }
                var svS = Application.Properties.getValue("smallValuesS");
                if (svS != null) {
                    _smallValuesS = svS as Boolean;
                }
                var svE = Application.Properties.getValue("smallValuesE");
                if (svE != null) {
                    _smallValuesE = svE as Boolean;
                }
                var svW = Application.Properties.getValue("smallValuesW");
                if (svW != null) {
                    _smallValuesW = svW as Boolean;
                }
                var mh = Application.Properties.getValue("metalHands");
                if (mh != null) {
                    _metalHands = mh as Boolean;
                }
                var bgp = Application.Properties.getValue("bgPattern");
                if (bgp != null && (bgp as Number) >= 1 && (bgp as Number) <= 3) {
                    // -1 default and -2 none both leave it off; a stored 2 (rings, removed) shows flow.
                    _bgPattern = ((bgp as Number) == 3) ? 3 : 1;
                }
                var bgc = Application.Properties.getValue("bgColor");
                var bgCol = (bgc != null && (bgc as Number) >= 0) ? (bgc as Number) : BG_COLOR_DEFAULT;
                var bgb = Application.Properties.getValue("bgBrightness");
                var bgLvl = 0.63;                // -1 default = medium (the web port's 160/255)
                if (bgb != null) {
                    if ((bgb as Number) == 1) {
                        bgLvl = 0.35;
                    } else if ((bgb as Number) == 3) {
                        bgLvl = 1.0;
                    } else if ((bgb as Number) == 4) {
                        bgLvl = 0.8;             // medium high; 4 because 1..3 were already stored
                    }
                }
                _bgTint = scaleColor(bgCol, bgLvl);
                var nsm = Application.Properties.getValue("nsMarkers");
                if (nsm != null) {
                    _nsMarkers = nsm as Boolean;
                }
                if (Toybox has :Complications) {
                    applyCompProp(SLOT_SE, "compSE");
                    applyCompProp(SLOT_NE, "compNE");
                    applyCompProp(SLOT_N, "compN");
                    var cn = Application.Properties.getValue("compN");
                    _nText = (cn != null && (cn as Number) == MODE_TEXT);
                    _compWeather[SLOT_N] = (cn != null && (cn as Number) == MODE_WEATHER);
                    applyCompProp(SLOT_S, "compS");
                    var cs = Application.Properties.getValue("compS");
                    _compWeather[SLOT_S] = (cs != null && (cs as Number) == MODE_WEATHER);
                    _sPersian = (cs != null && (cs as Number) == MODE_PERSIAN);
                    applyCompProp(SLOT_NW, "compNW");
                    applyCompProp(SLOT_W, "compW");
                    var cw = Application.Properties.getValue("compW");
                    _wStepsHr = (cw != null && (cw as Number) == MODE_STEPSHR);
                    applyCompProp(SLOT_E, "compE");
                    var ce = Application.Properties.getValue("compE");
                    _ePersian = (ce != null && (ce as Number) == MODE_PERSIAN);
                    _eDateWeekday = (ce != null && (ce as Number) == MODE_DATEWD);
                }
            } catch (ex) {
            }
        }
        var scl = (_secTickHidden && _secMajorHidden) ? 1.0 : CONTENT_SHRINK;
        if (scl != _contentScale) {
            // Everything sized off the content radius is rebuilt at the new scale.
            _contentScale = scl;
            _vectorFontTried = false;
            _gradArcs = null;
            _secMinor = null;
            _secMajor = null;
            _moonBuf = null;
            _moonBucket = -1;
        }
        if (_moonImage != prevMoonImage) {
            _moon = null;     // reload the selected drawable on next bake
            _moonBucket = -1; // and force that re-bake immediately
        }
        subscribeComps();
        WatchUi.requestUpdate();
    }

    //! Map one complication app-setting (compTypeFromCode codes) onto a slot.
    private function applyCompProp(slot as Number, key as String) as Void {
        var v = Application.Properties.getValue(key);
        var code = (v != null) ? (v as Number) : -1;
        // Convention: -2 = off (hide); >0 = a complication type or special mode;
        // -1 (or legacy 0) = default -> keep the code default from setCompDefaults().
        _compOff[slot] = (code == -2);
        if (code > 0) {
            var t = compTypeFromCode(code);
            if (t != null) {
                _compId[slot] = new Complications.Id(t as Complications.Type);
            }
        }
    }

    //! settings.xml complication code -> Complications.Type (null = default/unset).
    private function compTypeFromCode(code as Number) as Complications.Type or Null {
        switch (code) {
            case 1: return Complications.COMPLICATION_TYPE_HEART_RATE;
            case 2: return Complications.COMPLICATION_TYPE_STEPS;
            case 3: return Complications.COMPLICATION_TYPE_CALORIES;
            case 4: return Complications.COMPLICATION_TYPE_BODY_BATTERY;
            case 5: return Complications.COMPLICATION_TYPE_STRESS;
            case 6: return Complications.COMPLICATION_TYPE_PULSE_OX;
            case 7: return Complications.COMPLICATION_TYPE_RESPIRATION_RATE;
            case 8: return Complications.COMPLICATION_TYPE_INTENSITY_MINUTES;
            case 9: return Complications.COMPLICATION_TYPE_FLOORS_CLIMBED;
            case 10: return Complications.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE;
            case 11: return Complications.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE;
            case 12: return Complications.COMPLICATION_TYPE_ALTITUDE;
            case 13: return Complications.COMPLICATION_TYPE_SEA_LEVEL_PRESSURE;
            case 14: return Complications.COMPLICATION_TYPE_SUNRISE;
            case 15: return Complications.COMPLICATION_TYPE_SUNSET;
            case 16: return Complications.COMPLICATION_TYPE_DATE;
            case 17: return Complications.COMPLICATION_TYPE_WEEKDAY_MONTHDAY;
            case 18: return Complications.COMPLICATION_TYPE_CALENDAR_EVENTS;
            case 19: return Complications.COMPLICATION_TYPE_BATTERY;
        }
        return null;
    }

    //! Subscribe to all configured complications and seed their values. The
    //! change callback keeps them fresh; the registration is done once.
    private function subscribeComps() as Void {
        if (!(Toybox has :Complications)) {
            return;
        }
        if (!_compCbRegistered) {
            Complications.registerComplicationChangeCallback(method(:onComplicationChange));
            _compCbRegistered = true;
        }
        // Clear prior subscriptions first so re-applying settings doesn't accumulate
        // them (slots are rebuilt from scratch on every applyProperties).
        Complications.unsubscribeFromAllUpdates();
        for (var i = 0; i < SLOT_COUNT; i++) {
            if (_compId[i] != null) {
                Complications.subscribeToUpdates(_compId[i]);
                _compVal[i] = compValue(_compId[i]);
            }
        }
    }

    //! A complication's current value as a bare string ("" if unavailable).
    private function compValue(id as Complications.Id or Null) as String {
        if (!(Toybox has :Complications) || id == null) {
            return "";
        }
        try {
            var c = Complications.getComplication(id);
            if (c != null && c.value != null) {
                var v = c.value;
                // .toNumber() first: format("%d") on a Float is unreliable and
                // mangles large values.
                var vs = (v instanceof Lang.Float || v instanceof Lang.Double) ? v.toNumber().format("%d") : v.toString();
                var t = id.getType();
                var pct = t == Complications.COMPLICATION_TYPE_BATTERY
                    || t == Complications.COMPLICATION_TYPE_BODY_BATTERY
                    || t == Complications.COMPLICATION_TYPE_PULSE_OX;
                if (pct && vs.find("%") == null) {
                    vs += "%";
                }
                return vs;
            }
        } catch (ex) {
        }
        return "";
    }

    //! Display value for a slot. The well-known activity types are read from the
    //! on-device API directly (the subscribed complication value is redundant for
    //! them and unreliable for STEPS -- the complication reports the count scaled
    //! to thousands as a Float, e.g. 12.405 for 12405, which truncates to "12").
    //! Everything else uses the subscribed complication value, else "--".
    private function slotValue(slot as Number) as String {
        var id = _compId[slot];
        var t = (id != null) ? id.getType() : null;
        if (t == Complications.COMPLICATION_TYPE_HEART_RATE) { return heartRateText(); }
        if (t == Complications.COMPLICATION_TYPE_STEPS) { return stepsText(); }
        if (t == Complications.COMPLICATION_TYPE_INTENSITY_MINUTES) { return intensityMinutesText(); }
        if (t == Complications.COMPLICATION_TYPE_FLOORS_CLIMBED) { return floorsText(); }
        if (t == Complications.COMPLICATION_TYPE_DATE) { return dateText(); }
        var v = _compVal[slot] as String;
        if (v.length() > 0) {
            return v;
        }
        return "--";
    }

    //! Short field label for a configurable complication type.
    private function compLabel(type as Complications.Type) as String {
        if (type == Complications.COMPLICATION_TYPE_HEART_RATE) { return "HR"; }
        if (type == Complications.COMPLICATION_TYPE_STEPS) { return "STP"; }
        if (type == Complications.COMPLICATION_TYPE_CALORIES) { return "CAL"; }
        if (type == Complications.COMPLICATION_TYPE_BODY_BATTERY) { return "BB"; }
        if (type == Complications.COMPLICATION_TYPE_STRESS) { return "STR"; }
        if (type == Complications.COMPLICATION_TYPE_PULSE_OX) { return "OX"; }
        if (type == Complications.COMPLICATION_TYPE_RESPIRATION_RATE) { return "RSP"; }
        if (type == Complications.COMPLICATION_TYPE_INTENSITY_MINUTES) { return "IM"; }
        if (type == Complications.COMPLICATION_TYPE_FLOORS_CLIMBED) { return "FL"; }
        if (type == Complications.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE) { return "RUN"; }
        if (type == Complications.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE) { return "BIK"; }
        if (type == Complications.COMPLICATION_TYPE_ALTITUDE) { return "ALT"; }
        if (type == Complications.COMPLICATION_TYPE_SEA_LEVEL_PRESSURE) { return "BAR"; }
        if (type == Complications.COMPLICATION_TYPE_SUNRISE) { return "R"; }
        if (type == Complications.COMPLICATION_TYPE_SUNSET) { return "S"; }
        if (type == Complications.COMPLICATION_TYPE_DATE) { return ""; }
        if (type == Complications.COMPLICATION_TYPE_WEEKDAY_MONTHDAY) { return ""; }
        if (type == Complications.COMPLICATION_TYPE_CALENDAR_EVENTS) { return "EVT"; }
        if (type == Complications.COMPLICATION_TYPE_BATTERY) { return "BAT"; }
        return "?";
    }

    //! Lowercase label for the small N/S field adornment (body/movement types).
    private function cardinalLabel(type as Complications.Type) as String {
        if (type == Complications.COMPLICATION_TYPE_STEPS) { return "steps"; }
        if (type == Complications.COMPLICATION_TYPE_CALORIES) { return "cal"; }
        if (type == Complications.COMPLICATION_TYPE_BODY_BATTERY) { return "body"; }
        if (type == Complications.COMPLICATION_TYPE_STRESS) { return "stress"; }
        if (type == Complications.COMPLICATION_TYPE_PULSE_OX) { return "spo2"; }
        if (type == Complications.COMPLICATION_TYPE_RESPIRATION_RATE) { return "resp"; }
        if (type == Complications.COMPLICATION_TYPE_INTENSITY_MINUTES) { return "int"; }
        if (type == Complications.COMPLICATION_TYPE_FLOORS_CLIMBED) { return "floors"; }
        if (type == Complications.COMPLICATION_TYPE_WEEKLY_RUN_DISTANCE) { return "run"; }
        if (type == Complications.COMPLICATION_TYPE_WEEKLY_BIKE_DISTANCE) { return "bike"; }
        if (type == Complications.COMPLICATION_TYPE_BATTERY) { return "bat"; }
        if (type == Complications.COMPLICATION_TYPE_HEART_RATE) { return "hr"; }
        return "";
    }

    //! Inline "LABEL value" text for a diagonal radial field (label omitted if "").
    private function compInline(slot as Number, fallback as String) as String {
        if (_compOff[slot]) {
            return "";
        }
        var id = _compId[slot];
        if (id == null) {
            return fallback;
        }
        var lbl = compLabel(id.getType());
        var val = slotValue(slot);
        return (lbl.length() > 0) ? (lbl + " " + val) : val;
    }

    //! NW field text. Sun types keep the nice dynamic "next event" display
    //! (sunText); other time/position types show the complication value.
    private function nwFieldText() as String {
        if (_compOff[SLOT_NW]) {
            return "";
        }
        var id = _compId[SLOT_NW];
        if (id == null) {
            return sunText();
        }
        var t = id.getType();
        if (t == Complications.COMPLICATION_TYPE_SUNRISE || t == Complications.COMPLICATION_TYPE_SUNSET) {
            return sunText();
        }
        return compInline(SLOT_NW, sunText());
    }

    //! Complication-changed callback (system push) -> refresh + redraw.
    function onComplicationChange(id as Complications.Id) as Void {
        var hit = false;
        for (var i = 0; i < SLOT_COUNT; i++) {
            if (_compId[i] != null && id.equals(_compId[i])) {
                _compVal[i] = compValue(_compId[i]);
                hit = true;
            }
        }
        if (hit) {
            WatchUi.requestUpdate();
        }
    }

    //! Draw the four diagonal data fields (curved radial text), blitting a cached
    //! pool buffer that is only re-rendered when the field text changes.
    private function drawRadialFields(dc as Graphics.Dc, cx as Number, cy as Number, radius as Numeric, fullR as Number) as Void {
        if (!(dc has :drawRadialText) || _vectorFont == null) {
            return;
        }
        // NE energy (slot 1) and SE height (slot 0) complications, inline.
        var imText = compInline(SLOT_NE, "IM " + intensityMinutesText());
        var sun = nwFieldText();
        var utc = swFieldText();
        var fl = compInline(SLOT_SE, "FL " + floorsText());
        // Sleep state is part of the key: the gradient arcs are baked in only when
        // awake, so an enter/exit-sleep transition forces a rebuild.
        var key = imText + "|" + sun + "|" + utc + "|" + fl + (_isSleeping ? "|s" : "|w")
            + (_gradientOn ? "|g1" : "|g0") + "|t" + (_secTickHidden ? "x" : _secTickColor.format("%X"))
            + "|" + (_secMajorHidden ? "x" : _secMajorColor.format("%X")) + (_secTickAod ? "a" : "") + "|" + _radialColor.format("%X");

        var buf = (_radBuf != null) ? _radBuf.get() : null;
        if (buf == null || !key.equals(_radKey)) {
            // Pool buffer was purged, a label changed, or sleep flipped -> re-render
            // (the only place the costly drawRadialText / drawArc run).
            buf = renderRadialCache(dc, cx, cy, radius, fullR, imText, sun, utc, fl);
            _radKey = key;
        }
        if (buf != null) {
            dc.drawBitmap(0, 0, buf);
        }
    }

    //! (Re)render the four radial labels -- plus the gradient arcs when awake --
    //! into the cached transparent pool buffer and return it. Allocates the
    //! buffer from the graphics pool on first use.
    private function renderRadialCache(dc as Graphics.Dc, cx as Number, cy as Number, radius as Numeric, fullR as Number,
            imText as String, sun as String, utc as String, fl as String) as Graphics.BufferedBitmap or Null {
        var buf = (_radBuf != null) ? _radBuf.get() : null;
        if (buf == null) {
            _radBuf = Graphics.createBufferedBitmap({
                :width => dc.getWidth(),
                :height => dc.getHeight(),
                :alphaBlending => Graphics.ALPHA_BLENDING_FULL
            });
            buf = (_radBuf != null) ? _radBuf.get() : null;
        }
        if (buf == null) {
            return null;
        }
        var bdc = buf.getDc();
        bdc.setColor(Graphics.COLOR_TRANSPARENT, Graphics.COLOR_TRANSPARENT);
        bdc.clear();
        // Angle is degrees counter-clockwise from 3 o'clock. Top text uses CW
        // (renders outside the baseline), bottom uses CCW (renders inside it),
        // so push the bottom radius out to keep all four the same distance.
        var rTop = radius * 0.82;
        var rBot = rTop + fontH(dc, Graphics.FONT_XTINY) * 0.75;
        var cw = Graphics.RADIAL_TEXT_DIRECTION_CLOCKWISE;
        var ccw = Graphics.RADIAL_TEXT_DIRECTION_COUNTER_CLOCKWISE;
        bdc.setColor(_radialColor, Graphics.COLOR_TRANSPARENT);
        bdc.drawRadialText(cx, cy, _vectorFont, imText, Graphics.TEXT_JUSTIFY_CENTER, 45, rTop, cw);  // NE
        bdc.drawRadialText(cx, cy, _vectorFont, sun, Graphics.TEXT_JUSTIFY_CENTER, 135, rTop, cw);    // NW
        bdc.drawRadialText(cx, cy, _vectorFont, utc, Graphics.TEXT_JUSTIFY_CENTER, 225, rBot, ccw);   // SW
        bdc.drawRadialText(cx, cy, _vectorFont, fl, Graphics.TEXT_JUSTIFY_CENTER, 315, rBot, ccw);    // SE

        // Thin gradient arcs ride in the same buffer (interactive only, and only
        // when enabled). They are fully static, so this runs once and re-bakes
        // only on a sleep/gradient-toggle change (both in the cache key).
        if (!_isSleeping && _gradientOn) {
            if (_gradArcs == null) {
                buildGradientArcs(cx, cy, (radius * 0.97).toNumber());
            }
            drawGradientArcs(bdc);
        }
        // Second-tick track rides in the same buffer (static; dropped in low power
        // unless secTickAod keeps it).
        if ((!_isSleeping || _secTickAod) && !(_secTickHidden && _secMajorHidden)) {
            drawSecTicks(bdc, cx, cy, fullR); // full dial radius, not the content radius
        }
        return buf;
    }

    //! Build the four gradient arcs once. Each is a thin arc centred at centerDeg
    //! (+/- spanDeg) whose grey level fades black -> light gray -> black, stepped
    //! through short real sub-arcs. Only the per-step angles and colours are
    //! constant per device, so they are precomputed here; the per-frame draw is
    //! just setColor + drawArc (a true arc, so the curve stays smooth).
    private function buildGradientArcs(cx as Number, cy as Number, r as Number) as Void {
        _gradCx = cx;
        _gradCy = cy;
        _gradR = r;
        var specs = [[45, 0.8], [135, 1.0], [225, 0.6], [315, 0.6]];
        var spanDeg = 30;
        var segs = 12;
        var arcs = new [specs.size()];
        for (var n = 0; n < specs.size(); n++) {
            var centerDeg = specs[n][0];
            var intensity = specs[n][1];
            // Each step is [startDeg, endDeg, color]; sub-arcs overlap by 1 deg so
            // the joins between colour steps leave no gap.
            var steps = new [segs];
            for (var k = 0; k < segs; k++) {
                var t0 = k / (segs * 1.0);
                var t1 = (k + 1) / (segs * 1.0);
                var a0 = centerDeg - spanDeg + 2.0 * spanDeg * t0;
                var a1 = centerDeg - spanDeg + 2.0 * spanDeg * t1;
                var lvl = intensity * Math.sin(Math.PI * (t0 + t1) / 2.0); // 0 at ends, 1 at center
                var g = (lvl * 170).toNumber();                            // 0..0xAA
                steps[k] = [
                    (a0 - 1.0).toNumber(), (a1 + 1.0).toNumber(),
                    (g << 16) | (g << 8) | g
                ];
            }
            arcs[n] = steps;
        }
        _gradArcs = arcs;
    }

    //! Draw the precomputed gradient arcs as real arcs.
    private function drawGradientArcs(dc as Graphics.Dc) as Void {
        dc.setPenWidth(2);
        for (var n = 0; n < _gradArcs.size(); n++) {
            var steps = _gradArcs[n] as Lang.Array;
            for (var k = 0; k < steps.size(); k++) {
                var s = steps[k] as Lang.Array;
                dc.setColor(s[2], Graphics.COLOR_TRANSPARENT);
                dc.drawArc(_gradCx, _gradCy, _gradR, Graphics.ARC_COUNTER_CLOCKWISE, s[0], s[1]);
            }
        }
    }


    private function intensityMinutesText() as String {
        var info = ActivityMonitor.getInfo();
        if (info != null && (info has :activeMinutesWeek) && info.activeMinutesWeek != null) {
            return info.activeMinutesWeek.total.toString();
        }
        return "--";
    }

    private function floorsText() as String {
        var info = ActivityMonitor.getInfo();
        if (info != null && (info has :floorsClimbed) && info.floorsClimbed != null) {
            return info.floorsClimbed.toString();
        }
        return "--";
    }

    //! SW field: a short timezone label + the time at that zone's fixed UTC
    //! offset (selected via the watch-face-config style; UTC default; no DST).
    private function swFieldText() as String {
        if (_swOff) {
            return "";
        }
        var i = _tzStyle;
        if (i < 0 || i >= TZ_OFFSET.size()) {
            i = 0;
        }
        var stdOff = TZ_OFFSET[i] as Float;
        // DST is judged against the zone's standard-time local date+time, so the
        // changeover lands near the real ~02:00 transition (not local midnight).
        var ld = Gregorian.utcInfo(new Time.Moment(Time.now().value() + (stdOff * 3600).toNumber()),
            Time.FORMAT_SHORT);
        var nowFrac = Cal.doy(ld.year, ld.month, ld.day) + (ld.hour + ld.min / 60.0) / 24.0;
        var off = stdOff + Cal.dstHours(TZ_DST[i] as Number, ld.year, nowFrac);
        var info = Gregorian.utcInfo(new Time.Moment(Time.now().value() + (off * 3600).toNumber()),
            Time.FORMAT_SHORT);
        return TZ_LABEL[i] + " " + Lang.format("$1$:$2$",
            [info.hour.format("%02d"), info.min.format("%02d")]);
    }


    //! True when the observer is in the southern hemisphere (GPS first, weather
    //! fallback) -- wind barbs mirror their feathers there. Cached after the first
    //! known location: the hemisphere never changes within a session, so this must
    //! not leak a per-frame GPS/weather lookup into the 1 Hz wind-barb draw.
    private function observerSouthern() as Boolean {
        if (_southernKnown) {
            return _southern;
        }
        var loc = observerLoc();
        if (loc != null) {
            _southern = (loc.toRadians()[0] as Float) < 0.0;
            _southernKnown = true;
        }
        return _southern;
    }

    //! Observer location for astronomy: GPS fix first, then the weather observation
    //! point. A garbage GPS falls back to the *weather* location (matching sunLocation /
    //! the sun ring) rather than jumping straight to a default. Two unusable outcomes
    //! are distinguished: an **out-of-range** latitude only ever comes from the
    //! simulator's uninitialised GPS (lat/lon = 180), so that case substitutes a fixed
    //! default (Gothenburg) to keep the moon rendering in the sim; a genuinely **null**
    //! location (real watch, no GPS *and* no weather) returns null, so the bake draws
    //! the neutral upright phase instead of a fake inclination. (On a watch GPS is always
    //! within +/-90, so the Gothenburg branch is sim-only.)
    private function observerLoc() as Position.Location or Null {
        var loc = null;
        if (Toybox has :Position) {
            var pinfo = Position.getInfo();
            if (pinfo != null && pinfo.position != null) {
                loc = pinfo.position;
            }
        }
        if (locUnusable(loc)) {
            loc = sunLocation();  // weather observation point (then its own GPS fallback)
        }
        if (!locUnusable(loc)) {
            return loc;           // a real fix (GPS or weather)
        }
        // Unusable: out-of-range (loc != null) = the sim's 180 GPS -> fixed default;
        // genuinely null = no location at all -> null (upright phase).
        if (loc != null) {
            return new Position.Location({
                :latitude => 57.6114,
                :longitude => 11.7858,
                :format => :degrees
            });
        }
        return null;
    }

    //! True if a location is null or has an impossible latitude (|lat| > ~90.5 deg).
    //! Only the simulator's uninitialised GPS (lat/lon = 180) produces out-of-range.
    private function locUnusable(loc as Position.Location or Null) as Boolean {
        if (loc == null) {
            return true;
        }
        var latR = loc.toRadians()[0] as Float;
        return latR > 1.58 || latR < -1.58;
    }

    //! Location for sun calculations: prefer the cached weather observation
    //! position, fall back to the last known GPS fix (Positioning permission).
    private function sunLocation() as Position.Location or Null {
        if (Toybox has :Weather) {
            var conditions = Weather.getCurrentConditions();
            if (conditions != null && conditions.observationLocationPosition != null) {
                return conditions.observationLocationPosition;
            }
        }
        if (Toybox has :Position) {
            var info = Position.getInfo();
            if (info != null && info.position != null) {
                return info.position;
            }
        }
        return null;
    }

    //! Show the next sun event: sunset during the day, otherwise sunrise.
    //! Prefixed with R (rise) / S (set).
    private function sunText() as String {
        if (!(Toybox has :Weather)) {
            return "--";
        }
        var location = sunLocation();
        if (location == null) {
            return "--";
        }
        var now = Time.now();
        var sunrise = Weather.getSunrise(location, now);
        var sunset = Weather.getSunset(location, now);
        if (sunrise == null || sunset == null) {
            return "--";
        }
        var nowSec = now.value();
        var moment = sunrise;
        var prefix = "R ";
        if (nowSec > sunrise.value() && nowSec < sunset.value()) {
            moment = sunset;
            prefix = "S ";
        }
        var t = Gregorian.info(moment, Time.FORMAT_SHORT);
        return prefix + Lang.format("$1$:$2$", [t.hour.format("%d"), t.min.format("%02d")]);
    }

    //! Inner 24-hour day/night ring: a dark full-circle track, an amber arc
    //! over daylight (sunrise..sunset) and a pointer at the current time.
    //! Midnight is at the top, noon at the bottom.
    private function drawDayNightArc(dc as Graphics.Dc, cx as Number, cy as Number, radius as Number) as Void {
        var r = (radius * RING_R_FRAC).toNumber();

        // Sunrise/sunset (used for the sun-ring peak, the daylight arc, the pointer).
        var now = Time.now();
        var sr = null;
        var ss = null;
        if (Toybox has :Weather) {
            var loc = sunLocation();
            if (loc != null) {
                sr = Weather.getSunrise(loc, now);
                ss = Weather.getSunset(loc, now);
            }
        }

        // Full 24h track.
        dc.setPenWidth(2);
        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawArc(cx, cy, r, Graphics.ARC_CLOCKWISE, 0, 360);

        // 24 hour ticks + the gradient outer ring -- detail dropped in always-on.
        if (!_isSleeping) {
            var tIn = radius * 0.33;
            var tOut = radius * 0.37;
            if (_tickSin == null) {
                var ts24 = new [24];
                var tc24 = new [24];
                for (var i = 0; i < 24; i++) {
                    var ta = i * Math.PI / 12.0;
                    ts24[i] = Math.sin(ta);
                    tc24[i] = Math.cos(ta);
                }
                _tickSin = ts24;
                _tickCos = tc24;
            }
            for (var i = 0; i < 24; i++) {
                var ts = _tickSin[i];
                var tc = _tickCos[i];
                if (i % 6 == 0) {
                    dc.setPenWidth(2);
                } else {
                    dc.setPenWidth(1);
                }
                dc.drawLine(cx + tIn * ts, cy - tIn * tc, cx + tOut * ts, cy - tOut * tc);
            }
            // The daylight-arc midpoint is solar transit (the clockwise midpoint of the
            // daylight arc). At transit the sun crosses the meridian -- due south in the
            // northern hemisphere, due north in the southern -- so the south direction is
            // that midpoint, flipped 180 in the southern hemisphere.
            var peakDeg = hourToArcDegrees(12.0); // ~bottom when no sun data
            if (sr != null && ss != null) {
                var dsr = hourToArcDegrees(localHour(sr));
                var dss = hourToArcDegrees(localHour(ss));
                var span = dsr - dss;
                while (span < 0) {
                    span += 360;
                }
                peakDeg = dsr - span / 2;
            }
            // The gradient ring's bright side tracks the south marker (filled triangle).
            var southDeg = observerSouthern() ? peakDeg + 180 : peakDeg;
            drawSunRing(dc, cx, cy, (radius * 0.40).toNumber(), southDeg);

            // Compass marks: south (filled) on the bright side, north (outline) opposite.
            // Needs real sun data (else peakDeg is just civil noon at the bottom).
            if (_nsMarkers && sr != null && ss != null) {
                var ringOuter = (radius * 0.40).toNumber(); // the outer gradient (sun) ring
                // Colours track the gradient ring's endpoints: bright (0xAA) at the
                // peak/south, dark (0x55) at the opposite/north.
                drawCompassMark(dc, cx, cy, ringOuter, southDeg, true, 0xAAAAAA);        // bright = south
                drawCompassMark(dc, cx, cy, ringOuter, southDeg + 180, false, 0x555555); // dark = north
            }
        }

        // Daylight arc (skipped if no sun data is available).
        if (sr != null && ss != null) {
            // In always-on, match the night-track width to keep lit pixels low.
            dc.setPenWidth(_isSleeping ? 2 : 3);
            dc.setColor(_accentColor, Graphics.COLOR_TRANSPARENT);
            dc.drawArc(cx, cy, r, Graphics.ARC_CLOCKWISE,
                hourToArcDegrees(localHour(sr)), hourToArcDegrees(localHour(ss)));
        }

        var pointerColor = _accentColor;
        var clock = System.getClockTime();
        var h = clock.hour + clock.min / 60.0;
        // Moon position dot, on the day/night ring (radius r). Its gap to the amber
        // now-pointer is the moon-sun elongation (`_moonElongRad`, from RA): coincident ~
        // new, opposite ~ full. Angle = now-pointer angle minus the elongation, so it
        // tracks the now-pointer smoothly with no transit-flip jump. Constant size; painted
        // before the now-pointer so the amber dot wins on overlap. Gated by the moon-ring
        // setting (hidden when the arc is None) + a location with a moon that rises today;
        // AOD-dropped.
        if (!_isSleeping) {
            ensureMrs();
            if (!_moonArcHidden && _mrsState != 2 && _mrsState != 3) {
                var mta = h * Math.PI / 12.0 - _moonElongRad;
                dc.setColor(_moonArcColor, Graphics.COLOR_TRANSPARENT);
                dc.fillCircle(cx + r * Math.sin(mta), cy - r * Math.cos(mta), 4);
            }
        }
        var a = h * Math.PI / 12.0; // radians clockwise from the top (midnight at top)
        var px = cx + r * Math.sin(a);
        var py = cy - r * Math.cos(a);
        dc.setColor(pointerColor, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(px, py, 5);
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(px, py, 2);
    }

    //! Draw a full thin circle whose grey level peaks (light gray) at peakDeg
    //! and fades to black at the opposite side -- a soft highlight at max sun.
    private function drawSunRing(dc as Graphics.Dc, cx as Number, cy as Number, r as Number, peakDeg as Number) as Void {
        var segs = 8;
        dc.setPenWidth(1);
        for (var k = 0; k < segs; k++) {
            var a0 = k * 360.0 / segs;
            var a1 = (k + 1) * 360.0 / segs;
            var mid = (a0 + a1) / 2.0;
            var level = (1.0 + Math.cos((mid - peakDeg) * Math.PI / 180.0)) / 2.0;
            var g = (85 + level * 85).toNumber(); // dark gray (0x55) .. light gray (0xAA)
            dc.setColor((g << 16) | (g << 8) | g, Graphics.COLOR_TRANSPARENT);
            dc.drawArc(cx, cy, r, Graphics.ARC_COUNTER_CLOCKWISE, a0.toNumber(), a1.toNumber());
        }
    }

    //! Small compass triangle whose base sits on the outer gradient ring at radius `r`
    //! and drawArc-degree `deg`, pointing radially inward toward the dial. filled =
    //! south, outline = north.
    private function drawCompassMark(dc as Graphics.Dc, cx as Number, cy as Number, r as Number,
            deg as Number, filled as Boolean, color as Number) as Void {
        var a = deg * Math.PI / 180.0;
        var ca = Math.cos(a);
        var sa = Math.sin(a);
        // radial-outward unit = (ca, -sa) in screen coords; tangential = (sa, ca).
        var hw = r * 0.05;
        // Pull the base centre in so the two corners (offset tangentially by hw) land
        // exactly on the ring at radius r rather than at sqrt(r^2+hw^2) just beyond it.
        var rBase = Math.sqrt((r * r - hw * hw).toFloat());
        var rApex = r - r * 0.12; // apex pointing inward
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
            // fillPolygon needs integer points (floats render edges only).
            dc.fillPolygon([
                [apx.toNumber(), apy.toNumber()],
                [b1x.toNumber(), b1y.toNumber()],
                [b2x.toNumber(), b2y.toNumber()]
            ]);
        } else {
            dc.setPenWidth(1);
            dc.drawLine(apx, apy, b1x, b1y);
            dc.drawLine(b1x, b1y, b2x, b2y);
            dc.drawLine(b2x, b2y, apx, apy);
        }
    }

    //! Local hour-of-day (0..24, fractional) for a moment.
    private function localHour(moment as Time.Moment) as Float {
        var i = Gregorian.info(moment, Time.FORMAT_SHORT);
        return i.hour + i.min / 60.0;
    }

    //! Map hour-of-day to drawArc degrees (0=3 o'clock, CCW positive) with
    //! midnight at the top and noon at the bottom.
    private function hourToArcDegrees(h as Float) as Number {
        var d = 90.0 - 15.0 * h;
        if (d < 0.0) {
            d += 360.0;
        }
        return d.toNumber();
    }

    //! Draw the four cardinal data fields at the up/down/left/right positions.
    private function drawDataFields(dc as Graphics.Dc, cx as Number, cy as Number, radius as Number) as Void {
        var off = radius * 0.58;

        // Up (N, slot 2): body/movement complication, adornment above.
        drawCardinalComp(dc, cx, cy - off, SLOT_N, true);

        // Down (S, slot 3): body/movement complication, adornment below.
        drawCardinalComp(dc, cx, cy + off + radius * 0.02, SLOT_S, false);

        // Left (W, slot 5): the weather composite by default, else a complication.
        var leftX = cx - off - radius * 0.05;
        if (_compOff[SLOT_W]) {
            // hidden -- draw nothing
        } else if (_wStepsHr) {
            // Two lines: steps (footprints) over heart rate (heart), icons and
            // values each vertically aligned.
            drawStepsHr(dc, leftX, cy);
        } else if (_compId[SLOT_W] == null) {
            // weather icon (top), a precip-chance bar, then the temperature.
            var cond = currentConditions();
            drawWeatherIcon(dc, leftX, cy - 16, 16);
            // Thin precip-chance bar between the glyph and the temperature, only when
            // it's high enough to be worth showing (interactive only).
            if (!_isSleeping && cond != null && cond.precipitationChance != null
                    && cond.precipitationChance >= 20) {
                drawPrecipBar(dc, leftX, cy + 3, radius * 0.18, cond.precipitationChance);
            }
            drawValue(dc, leftX, cy + 22, temperatureText(), SLOT_W);
            // Further left: wind barb (interactive only; skip calm wind < 2 m/s).
            if (!_isSleeping && cond != null && cond.windSpeed != null && cond.windBearing != null
                    && cond.windSpeed >= 2.0) {
                drawWindBarb(dc, leftX - radius * 0.22, cy - radius * 0.02, radius * 0.11,
                    cond.windSpeed, cond.windBearing);
            }
        } else {
            drawSideComp(dc, leftX, cy - 16, _skipLabels ? cy : cy + 22, SLOT_W);
        }

        // Right (E, slot 6): date above the time by default, else a complication.
        // The bottom value sits at the temperature's y so the two line up.
        var rightX = cx + off + radius * 0.07;
        if (_compOff[SLOT_E]) {
            // hidden -- draw nothing
        } else if (_ePersian) {
            // Persian Solar: Jalali date (Tehran's date) above Tehran time.
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.drawText(rightX, cy - 16, vfont(Graphics.FONT_XTINY, SLOT_E), persianDateText(),
                Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
            drawValue(dc, rightX, cy + 22, tehranTimeText(), SLOT_E);
        } else if (_eDateWeekday) {
            // Date over the 3-letter weekday.
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            var j = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
            if (_wStepsHr) {
                // W is the small two-line steps+HR composite: match it so E and W
                // align -- both lines small, persian-style padding (fh*0.5).
                var dy = fontH(dc, Graphics.FONT_XTINY) * 0.5;
                dc.drawText(rightX, cy - dy, vfont(Graphics.FONT_XTINY, SLOT_E), dateText(), j);
                dc.drawText(rightX, cy + dy, vfont(Graphics.FONT_XTINY, SLOT_E), weekdayText(), j);
            } else {
                dc.drawText(rightX, cy - 16, vfont(Graphics.FONT_XTINY, SLOT_E), dateText(), j);
                drawValue(dc, rightX, cy + 22, weekdayText(), SLOT_E);
            }
        } else if (_compId[SLOT_E] == null) {
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.drawText(rightX, cy - 16, vfont(Graphics.FONT_XTINY, SLOT_E), dateText(),
                Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
            drawValue(dc, rightX, cy + 22, timeOfDayText(), SLOT_E);
        } else {
            drawSideComp(dc, rightX, cy - 16, _skipLabels ? cy : cy + 22, SLOT_E);
        }
    }

    //! A side field (W/E) holding a complication: short label on top, value below
    //! -- mirrors the weather/time composite's two-line layout. The label is empty
    //! for self-evident types (e.g. date), leaving just the value.
    private function drawSideComp(dc as Graphics.Dc, x as Numeric, topY as Numeric,
            valY as Numeric, slot as Number) as Void {
        var id = _compId[slot];
        var t = (id != null) ? id.getType() : null;
        var lbl = cardinalLabel(t);
        if (!_skipLabels && lbl.length() > 0) {
            dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
            var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
            if (_labelFont != null) {
                dc.drawText(x, topY, _labelFont, lbl, just);
            } else {
                dc.drawText(x, topY, Graphics.FONT_XTINY, lbl, just);
            }
        }
        drawValue(dc, x, valY, slotValue(slot), slot);
    }

    //! Tehran moment (UTC+3:30, no DST -- Iran dropped DST in 2022) as a Gregorian Info.
    private function tehranInfo() as Gregorian.Info {
        return Gregorian.utcInfo(new Time.Moment(Time.now().value() + 12600), Time.FORMAT_SHORT);
    }

    //! Persian Solar (Jalali) date for Tehran's current date, compact "D Mon" (e.g. "18 Kho").
    private function persianDateText() as String {
        var t = tehranInfo();
        var j = Cal.toJalali(t.year, t.month, t.day);
        // Four letters where the name allows; Tir and Dey are only three.
        var mon = ["Farv", "Ordi", "Khor", "Tir", "Mord", "Shah", "Mehr", "Aban", "Azar", "Dey", "Bahm", "Esfa"];
        return (j[2] as Number).format("%d") + " " + (mon[(j[1] as Number) - 1] as String);
    }

    //! Tehran clock, 24-hour "H:MM".
    private function tehranTimeText() as String {
        var t = tehranInfo();
        return Lang.format("$1$:$2$", [t.hour.format("%d"), t.min.format("%02d")]);
    }

    //! Draw a single value centered at (x, y) for the given field slot (selects the
    //! per-field small-font toggle).
    private function drawValue(dc as Graphics.Dc, x as Numeric, y as Numeric, value as String, slot as Number) as Void {
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        dc.drawText(x, y, vfont(Graphics.FONT_TINY, slot), value,
            Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
    }

    //! Whether the given field slot draws its value in the small font.
    private function smallForSlot(slot as Number) as Boolean {
        if (slot == SLOT_N) { return _smallValuesN; }
        if (slot == SLOT_S) { return _smallValuesS; }
        if (slot == SLOT_E) { return _smallValuesE; }
        if (slot == SLOT_W) { return _smallValuesW; }
        return false;
    }

    //! The proportional vector font for a bitmap role (FONT_TINY/FONT_XTINY), or the
    //! bitmap font itself when no scalable face was available (the fallback).
    private function roleFont(bm as Graphics.FontType) as Graphics.FontType or Graphics.VectorFont {
        if (bm == Graphics.FONT_TINY) { return _valueFont != null ? _valueFont : bm; }
        if (bm == Graphics.FONT_XTINY) { return _xtinyFont != null ? _xtinyFont : bm; }
        return bm;
    }

    //! Height of the font actually used for a bitmap role -- measured on the resolved
    //! (vector or fallback) font so layout offsets track the rendered glyphs.
    private function fontH(dc as Graphics.Dc, bm as Graphics.FontType) as Number {
        return dc.getFontHeight(roleFont(bm));
    }

    //! The font to draw a value in: the per-field "small values" font (_labelFont, the
    //! smaller proportional vector) when that field's toggle is on, else the proportional
    //! vector font for the role (bitmap fallback in roleFont).
    private function vfont(current as Graphics.FontType, slot as Number) as Graphics.FontType or Graphics.VectorFont {
        if (smallForSlot(slot)) {
            return _labelFont != null ? _labelFont : Graphics.FONT_XTINY;
        }
        return roleFont(current);
    }

    //! Thin horizontal precip-chance bar (amber fill over a dark track) centred
    //! at (x, y), total width w. chance is 0..100.
    private function drawPrecipBar(dc as Graphics.Dc, x as Numeric, y as Numeric,
            w as Float, chance as Number) as Void {
        var x0 = x - w / 2.0;
        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.fillRectangle(x0, y, w, 2);
        var fw = (w * chance / 100.0).toNumber();
        if (fw > 0) {
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.fillRectangle(x0, y, fw, 2);
        }
    }

    //! Draw a cardinal (N/S) complication: the value in data colour, with a small
    //! adornment above (N) or below (S) -- the heart icon for heart rate (dropped
    //! in always-on, like before), otherwise a tiny-font type label.
    private function drawCardinalComp(dc as Graphics.Dc, x as Numeric, y as Numeric,
            slot as Number, isNorth as Boolean) as Void {
        if (_compOff[slot]) {
            return;
        }
        // Compact look: when W and E are both two-line composites, shrink N/S to
        // the small font too so all four data fields match.
        var cardFont = (_wStepsHr && _eDateWeekday) ? Graphics.FONT_XTINY : Graphics.FONT_TINY;
        var textH = fontH(dc, cardFont);
        if (slot == SLOT_N && _nText) {
            // "Show text": just the user's string, nudged up a bit; no value/heart/label.
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.drawText(x, y - textH * 0.25, vfont(cardFont, slot), _text,
                Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
            return;
        }
        if (_compWeather[slot]) {
            // "Weather": icon + temperature on one line, no wind barb, no label;
            // nudged a line clear of centre (up on N, down on S).
            drawWeatherInline(dc, x, y + (isNorth ? -textH * 0.6 : textH * 0.6), textH, vfont(cardFont, slot));
            return;
        }
        if (slot == SLOT_S && _sPersian) {
            // "Persian Solar" at S: Jalali date over Tehran time, both small font,
            // a line below centre.
            drawPersianSmall(dc, x, y + textH * 0.6);
            return;
        }
        var id = _compId[slot];
        var t = (id != null) ? id.getType() : null;

        // N/S carry a label beside the value (not the heart icon) for non-HR types;
        // nudge the field outward a touch (N up, S down) so the label clears the ring.
        var vy = y;
        var vvy = 0.0;
        if (t != null && t != Complications.COMPLICATION_TYPE_HEART_RATE) {
            vy += isNorth ? -textH * .50 : textH * 0.55;
            vvy = isNorth ?  -textH * 0.15 : textH * 0.10;
        } else if (t != null && t == Complications.COMPLICATION_TYPE_HEART_RATE) {
            vy += isNorth ? -textH * .15 : 0.0;
            vvy = isNorth ? textH * 0.10 : 0.0;
        }

        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        dc.drawText(x, vy-vvy, vfont(cardFont, slot), slotValue(slot),
            Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);

        if (t == Complications.COMPLICATION_TYPE_HEART_RATE) {
            if (!_isSleeping) {
                dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
                var iconH = fontH(dc, Graphics.FONT_XTINY) * 0.65;
                drawHeart(dc, x, isNorth ? (vy - textH) : (vy + textH), iconH / 0.6875);
            }
        } else if (t != null) {
            dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
            var ly = isNorth ? (vy - textH * 0.7) : (vy + textH * 0.7);
            var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
            if (_labelFont != null) {
                dc.drawText(x, ly, _labelFont, cardinalLabel(t), just);
            } else {
                dc.drawText(x, ly, Graphics.FONT_XTINY, cardinalLabel(t), just);
            }
        }
    }

    //! Inline weather for an N/S slot: the weather icon and temperature on one line,
    //! centred at (x, y), no wind barb or label. Icon sized to the FONT_TINY line.
    private function drawWeatherInline(dc as Graphics.Dc, x as Numeric, y as Numeric,
            textH as Numeric, font as Graphics.FontType or Graphics.VectorFont) as Void {
        var temp = temperatureText();
        var r = (textH * 0.45).toNumber();
        var gap = 4;
        var tw = dc.getTextWidthInPixels(temp, font);
        var left = x - (2 * r + gap + tw) / 2;
        drawWeatherIcon(dc, left + r, y, r);
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        dc.drawText(left + 2 * r + gap, y, font, temp,
            Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER);
    }

    //! Persian Solar for the S slot: Jalali date over Tehran time, BOTH in the
    //! smaller font (FONT_XTINY), stacked around (x, y).
    private function drawPersianSmall(dc as Graphics.Dc, x as Numeric, y as Numeric) as Void {
        var fh = fontH(dc, Graphics.FONT_XTINY);
        var just = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        dc.drawText(x, y - fh * 0.5, vfont(Graphics.FONT_XTINY, SLOT_S), persianDateText(), just);
        dc.drawText(x, y + fh * 0.5, vfont(Graphics.FONT_XTINY, SLOT_S), tehranTimeText(), just);
    }

    //! W "Steps + HR" composite: heart rate (top) over steps (bottom), two
    //! small-font lines with persian-style padding (fh*0.5), nudged a bit left.
    //! HR is a centred value with a small heart just to its left; steps is a
    //! plain centred value.
    private function drawStepsHr(dc as Graphics.Dc, x as Numeric, cy as Numeric) as Void {
        var steps = stepsText();
        var hr = heartRateText();
        var fh = fontH(dc, Graphics.FONT_XTINY);
        var dy = fh * 0.5;
        var lx = x - 8;   // nudge the whole composite a bit left
        var hsize = fh * 0.6;
        var gap = 4;
        var vf = vfont(Graphics.FONT_XTINY, SLOT_W);
        var hw = dc.getTextWidthInPixels(hr, vf);
        var left = lx - (hsize + gap + hw) / 2.0;   // centre the heart+value group at lx
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        // HR (top): heart + value, the group centred.
        drawHeart(dc, left + hsize / 2.0, cy - dy, hsize);
        dc.drawText(left + hsize + gap, cy - dy, vf, hr,
            Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER);
        // Steps (bottom): plain centred value.
        dc.drawText(lx, cy + dy, vf, steps,
            Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
    }

    //! Fill a heart of the given width centered at (cx, cy) using the classic
    //! parametric heart curve as one filled polygon. Points must be integers
    //! for fillPolygon to fill (floats render as edges only).
    private function drawHeart(dc as Graphics.Dc, cx as Numeric, cy as Numeric, w as Float) as Void {
        // The curve shape is constant; only scale/position change. Build the
        // unit-curve points once (+6 recenter baked into hy), then per frame it
        // is just a scale+offset -- no per-frame trig.
        if (_heartHx == null) {
            var n = 40;
            var hxs = new [n];
            var hys = new [n];
            for (var i = 0; i < n; i++) {
                var t = i * (Math.PI * 2.0 / n);
                var st = Math.sin(t);
                hxs[i] = 16.0 * st * st * st;
                hys[i] = 13.0 * Math.cos(t) - 5.0 * Math.cos(2.0 * t)
                    - 2.0 * Math.cos(3.0 * t) - Math.cos(4.0 * t) + 6.0;
            }
            _heartHx = hxs;
            _heartHy = hys;
        }
        var scale = w / 32.0;
        var hx = _heartHx;
        var hy = _heartHy;
        var steps = hx.size();
        var pts = new [steps];
        for (var i = 0; i < steps; i++) {
            pts[i] = [(cx + scale * hx[i]).toNumber(), (cy - scale * hy[i]).toNumber()];
        }
        dc.fillPolygon(pts);
    }

    private function heartRateText() as String {
        // On-device, the live HR for a watchface comes from Activity.Info.
        var act = Activity.getActivityInfo();
        if (act != null && act.currentHeartRate != null) {
            return act.currentHeartRate.toString();
        }
        // Fallback: latest logged sample (this is what the simulator feeds via
        // Health Monitoring; Activity.Info HR is not simulated for watchfaces).
        if (ActivityMonitor has :getHeartRateHistory) {
            var sample = ActivityMonitor.getHeartRateHistory(1, true).next();
            if (sample != null && sample.heartRate != null
                    && sample.heartRate != ActivityMonitor.INVALID_HR_SAMPLE) {
                return sample.heartRate.toString();
            }
        }
        return "--";
    }

    private function stepsText() as String {
        var info = ActivityMonitor.getInfo();
        if (info != null && info.steps != null) {
            return info.steps.toString();
        }
        return "--";
    }

    private function temperatureText() as String {
        var conditions = currentConditions();
        if (conditions != null && conditions.temperature != null) {
            var value = conditions.temperature.toFloat();
            if (System.getDeviceSettings().temperatureUnits == System.UNIT_STATUTE) {
                value = value * 9.0 / 5.0 + 32.0; // float math (was integer-divided)
            }
            return Math.round(value).toNumber().format("%d") + "°"; // nearest, not truncated
        }
        return "--";
    }

    private function timeOfDayText() as String {
        var clock = System.getClockTime();
        var hour = clock.hour;
        if (!System.getDeviceSettings().is24Hour) {
            hour = hour % 12;
            if (hour == 0) {
                hour = 12;
            }
        }
        return Lang.format("$1$:$2$", [hour.format("%d"), clock.min.format("%02d")]);
    }

    private function dateText() as String {
        var info = Gregorian.info(Time.now(), Time.FORMAT_MEDIUM);
        return Lang.format("$1$ $2$", [info.day.format("%02d"), info.month]);
    }

    //! Today's weekday as a 3-letter English abbreviation (locale-independent via Cal).
    private function weekdayText() as String {
        var info = Gregorian.info(Time.now(), Time.FORMAT_SHORT);
        var names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        return names[Cal.weekday(info.year, info.month, info.day)] as String;
    }

    //! Look up the cached current weather conditions, guarding devices without
    //! the Weather API.
    private function currentConditions() as Weather.CurrentConditions or Null {
        if (Toybox has :Weather) {
            return Weather.getCurrentConditions();
        }
        return null;
    }

    //! Draw a small weather glyph (sun / cloud / rain / snow) centered at (x, y).
    private function drawWeatherIcon(dc as Graphics.Dc, x as Numeric, y as Numeric, r as Numeric) as Void {
        var conditions = currentConditions();
        var category = "cloud";
        if (conditions != null && conditions.condition != null) {
            category = weatherCategory(conditions.condition);
        }

        if (category.equals("clear")) {
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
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

        if (category.equals("fog")) {
            // Stacked horizontal lines with staggered ends (drifting fog/haze).
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(2);
            for (var i = 0; i < 4; i++) {
                var ly = y - r * 0.55 + i * r * 0.36;
                var inset = (i % 2 == 0) ? r * 0.22 : 0.0;
                dc.drawLine(x - r * 0.85 + inset, ly, x + r * 0.85 - inset, ly);
            }
            return;
        }

        // Cloud body shared by cloud / rain / snow / storm.
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        var cloudY = (category.equals("cloud")) ? y : y - r * 0.4;
        dc.fillCircle(x - r * 0.55, cloudY, r * 0.45);
        dc.fillCircle(x + r * 0.5, cloudY, r * 0.42);
        dc.fillCircle(x, cloudY - r * 0.35, r * 0.5);
        dc.fillRectangle(x - r * 0.95, cloudY, r * 1.9, r * 0.5);

        if (category.equals("rain")) {
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(2);
            for (var i = -1; i <= 1; i++) {
                var dx = x + i * r * 0.5;
                dc.drawLine(dx, cloudY + r * 0.6, dx - r * 0.15, cloudY + r * 1.1);
            }
        } else if (category.equals("snow")) {
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            for (var i = -1; i <= 1; i++) {
                dc.fillCircle(x + i * r * 0.5, cloudY + r * 0.85, 2);
            }
        } else if (category.equals("storm")) {
            // Lightning bolt below the cloud.
            dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(3);
            dc.drawLine(x + r * 0.13, cloudY + r * 0.40, x - r * 0.13, cloudY + r * 0.92);
            dc.drawLine(x - r * 0.13, cloudY + r * 0.92, x + r * 0.07, cloudY + r * 0.92);
            dc.drawLine(x + r * 0.07, cloudY + r * 0.92, x - r * 0.13, cloudY + r * 1.40);
        }
    }

    //! Wind barb (meteorological): a staff pointing into the wind with feathers
    //! encoding speed in knots -- half feather = 5 kt, full = 10 kt, pennant =
    //! 50 kt. Capped at 60 kt (one pennant + one full). bearingDeg is the compass
    //! direction the wind blows FROM (0 = N, clockwise). len is the staff length.
    private function drawWindBarb(dc as Graphics.Dc, x as Numeric, y as Numeric,
            len as Float, speedMps as Float, bearingDeg as Number) as Void {
        var kt = speedMps * 1.94384;
        var units = ((kt + 2.5) / 5.0).toNumber(); // count of 5-kt units (nearest 5)
        if (units > 12) {
            units = 12;                             // cap at 60 kt
        }
        dc.setColor(_dataColor, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(1);
        if (units <= 0) {
            dc.drawCircle(x, y, 3);                 // calm
            return;
        }
        var rad = Math.PI / 180.0;
        var b = bearingDeg * rad;
        var dx = Math.sin(b);                       // along the staff, toward the wind source
        var dy = -Math.cos(b);
        var hx = (len / 2.0) * dx;
        var hy = (len / 2.0) * dy;
        var fx = x + hx;                            // upwind end (feathers attach here)
        var fy = y + hy;
        dc.drawLine(x - hx, y - hy, fx, fy);

        var full = len * 0.36;
        var half = len * 0.20;
        var step = len * 0.18;
        // Feathers slant back to one side -- mirrored in the southern hemisphere.
        var side = observerSouthern() ? -105.0 : 105.0;
        var fAng = Math.atan2(dy, dx) + side * rad;
        var fdx = Math.cos(fAng);
        var fdy = Math.sin(fAng);

        var pos = 0.0;                              // distance from the upwind end inward
        if (units >= 10) {                          // one pennant (50 kt)
            var px = fx - step * dx;
            var py = fy - step * dy;
            dc.fillPolygon([
                [fx.toNumber(), fy.toNumber()],
                [(fx + full * fdx).toNumber(), (fy + full * fdy).toNumber()],
                [px.toNumber(), py.toNumber()]
            ]);
            pos = step * 1.6;
            units -= 10;
        }
        for (var i = 0; i < units / 2; i++) {       // full feathers (10 kt)
            var ax = fx - pos * dx;
            var ay = fy - pos * dy;
            dc.drawLine(ax, ay, ax + full * fdx, ay + full * fdy);
            pos += step;
        }
        if (units % 2 > 0) {                         // a single half feather (5 kt)
            if (pos == 0.0) {                       // sit it in from the tip if alone
                pos = step;
            }
            var ax = fx - pos * dx;
            var ay = fy - pos * dy;
            dc.drawLine(ax, ay, ax + half * fdx, ay + half * fdy);
        }
    }

    //! Bucket a Weather condition code into clear / rain / snow / storm / fog /
    //! cloud. The "chance of" codes deliberately fall through to cloud -- the
    //! precip bar carries the probability, so the glyph stays a plain cloud
    //! rather than over-stating it as steady rain/snow.
    private function weatherCategory(condition as Number) as String {
        if (condition == Weather.CONDITION_CLEAR
                || condition == Weather.CONDITION_MOSTLY_CLEAR
                || condition == Weather.CONDITION_PARTLY_CLEAR
                || condition == Weather.CONDITION_FAIR
                || condition == Weather.CONDITION_PARTLY_CLOUDY) {
            return "clear";
        }
        if (condition == Weather.CONDITION_RAIN
                || condition == Weather.CONDITION_LIGHT_RAIN
                || condition == Weather.CONDITION_HEAVY_RAIN
                || condition == Weather.CONDITION_SCATTERED_SHOWERS
                || condition == Weather.CONDITION_SHOWERS
                || condition == Weather.CONDITION_LIGHT_SHOWERS
                || condition == Weather.CONDITION_HEAVY_SHOWERS
                || condition == Weather.CONDITION_DRIZZLE
                || condition == Weather.CONDITION_FREEZING_RAIN
                || condition == Weather.CONDITION_UNKNOWN_PRECIPITATION) {
            return "rain";
        }
        if (condition == Weather.CONDITION_SNOW
                || condition == Weather.CONDITION_LIGHT_SNOW
                || condition == Weather.CONDITION_HEAVY_SNOW
                || condition == Weather.CONDITION_FLURRIES
                || condition == Weather.CONDITION_SLEET
                || condition == Weather.CONDITION_ICE
                || condition == Weather.CONDITION_ICE_SNOW
                || condition == Weather.CONDITION_WINTRY_MIX
                || condition == Weather.CONDITION_RAIN_SNOW
                || condition == Weather.CONDITION_LIGHT_RAIN_SNOW
                || condition == Weather.CONDITION_HEAVY_RAIN_SNOW) {
            return "snow";
        }
        if (condition == Weather.CONDITION_THUNDERSTORMS
                || condition == Weather.CONDITION_SCATTERED_THUNDERSTORMS
                || condition == Weather.CONDITION_CHANCE_OF_THUNDERSTORMS
                || condition == Weather.CONDITION_HAIL
                || condition == Weather.CONDITION_SQUALL
                || condition == Weather.CONDITION_TORNADO
                || condition == Weather.CONDITION_HURRICANE
                || condition == Weather.CONDITION_TROPICAL_STORM) {
            return "storm";
        }
        if (condition == Weather.CONDITION_FOG
                || condition == Weather.CONDITION_MIST
                || condition == Weather.CONDITION_HAZE
                || condition == Weather.CONDITION_HAZY
                || condition == Weather.CONDITION_SMOKE
                || condition == Weather.CONDITION_DUST
                || condition == Weather.CONDITION_SAND
                || condition == Weather.CONDITION_SANDSTORM
                || condition == Weather.CONDITION_VOLCANIC_ASH) {
            return "fog";
        }
        return "cloud";
    }

    //! Second hand: a thin white hand with the outer (tip) segment in the
    //! accent colour, a short tail, and a black outline.
    private function drawSecondHand(dc as Graphics.Dc, cx as Number, cy as Number,
            angle as Float, innerR as Float, length as Float) as Void {
        var sin = Math.sin(angle);
        var cos = Math.cos(angle);
        var dx = sin; var dy = -cos; var px = cos; var py = sin;
        var split = length * 0.80; // accent tip = outer ~20% of the hand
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
        if (!_metalHands) {
            dc.setPenWidth(3);
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            dc.drawLine(x0, y0, xs, ys);
        } else {
            // Metal banding on the shaft: nested rects, grey edges -> white centre.
            var sdark = scaleColor(0xFFFFFF, 0.45);
            for (var i = 0; i < 3; i++) {
                var t = i / 2.0;
                var s = 1.0 - 0.85 * t;
                dc.setColor(lerpColor(sdark, 0xFFFFFF, t), Graphics.COLOR_TRANSPARENT);
                handRect(dc, cx, cy, dx, dy, px, py, innerR, split, 1.5 * s, 1.5 * s);
            }
        }
        // Accent tip.
        if (!_metalHands) {
            dc.setPenWidth(3);
            dc.setColor(_accentColor, Graphics.COLOR_TRANSPARENT);
            dc.drawLine(xs, ys, x1, y1);
        } else {
            // Metal banding on the tip: nested rects, dark edges -> bright centre.
            var hwTip = 1.5;
            var dark = scaleColor(_accentColor, 0.45);
            var bright = lerpColor(_accentColor, 0xFFFFFF, 0.3);
            var bands = 3;
            for (var i = 0; i < bands; i++) {
                var t = i / (bands - 1.0);
                var s = 1.0 - 0.85 * t;
                dc.setColor(lerpColor(dark, bright, t), Graphics.COLOR_TRANSPARENT);
                handRect(dc, cx, cy, dx, dy, px, py, split, length, hwTip * s, hwTip * s);
            }
        }
        // Thin black cut at the white->accent transition.
        drawHandCut(dc, cx, cy, angle, split, 3.0);
    }

    //! Hour hand: a tapered amber baton ending in an open ring ("skeleton" /
    //! pomme) tip, so the longer minute hand sweeps visibly through it. The grey
    //! under-pass (wider body, thicker ring) reads as a polished bevel.
    //! Angle is radians, clockwise from 12 o'clock.
    private function drawHourHand(dc as Graphics.Dc, cx as Number, cy as Number,
            angle as Float, innerR as Float, length as Float, penWidth as Number, color as Number) as Void {
        var sin = Math.sin(angle);
        var cos = Math.cos(angle);
        var dx = sin;                      // along the hand (outward)
        var dy = -cos;
        var px = cos;                      // perpendicular
        var py = sin;
        var hw = penWidth / 2.0;
        var ringR = hw + 2.0;
        var ringCtr = length - ringR;      // ring centre along the hand
        var bodyEnd = length - 2.0 * ringR; // body meets the ring's inner edge
        var rcx = cx + ringCtr * dx;
        var rcy = cy + ringCtr * dy;
        // Outline (grey bevel): tapered body + ring, one pixel proud.
        dc.setColor(0x808080, Graphics.COLOR_TRANSPARENT);
        handRect(dc, cx, cy, dx, dy, px, py, innerR - 1.0, bodyEnd, hw + 1.0, 3.5);
        dc.setPenWidth(5);
        dc.drawCircle(rcx, rcy, ringR);
        // Fill: body tapers from full width down to the ring's stroke weight.
        if (_isSleeping || !_metalHands) {
            dc.setColor(color, Graphics.COLOR_TRANSPARENT);
            handRect(dc, cx, cy, dx, dy, px, py, innerR, bodyEnd, hw, 2.5);
        } else {
            // Metal banding: nested tapered bodies, dark edges -> bright centre.
            var dark = scaleColor(color, 0.45);
            var bright = lerpColor(color, 0xFFFFFF, 0.3);
            var bands = 5;
            for (var i = 0; i < bands; i++) {
                var t = i / (bands - 1.0);
                var s = 1.0 - 0.85 * t;
                dc.setColor(lerpColor(dark, bright, t), Graphics.COLOR_TRANSPARENT);
                handRect(dc, cx, cy, dx, dy, px, py, innerR, bodyEnd, hw * s, 2.5 * s);
            }
        }
        // Open-ring tip stays solid accent.
        dc.setColor(color, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(3);
        dc.drawCircle(rcx, rcy, ringR);
    }

    //! Minute hand: a tapered amber lance that narrows to a sharp point, giving a
    //! silhouette distinct from the hour hand's open ring. Grey under-pass bevel.
    private function drawMinuteHand(dc as Graphics.Dc, cx as Number, cy as Number,
            angle as Float, innerR as Float, length as Float, penWidth as Number, color as Number) as Void {
        var sin = Math.sin(angle);
        var cos = Math.cos(angle);
        var dx = sin;
        var dy = -cos;
        var px = cos;
        var py = sin;
        var hw = penWidth / 2.0;
        var shoulder = length * 0.90;      // parallel body up to here, then a short blunt point
        dc.setColor(0x808080, Graphics.COLOR_TRANSPARENT);
        lancePoly(dc, cx, cy, dx, dy, px, py, innerR - 1.0, shoulder, length + 1.5, hw + 1.0);
        if (_isSleeping || !_metalHands) {
            // Always-on or metal off: single solid fill.
            dc.setColor(color, Graphics.COLOR_TRANSPARENT);
            lancePoly(dc, cx, cy, dx, dy, px, py, innerR, shoulder, length, hw);
            return;
        }
        // Metal/gradient fill: nested lances from full width (dark) to a thin centre
        // (bright) -> a cylindrical highlight across the hand. Bright tip falls out
        // since every band tapers to the same point.
        var dark = scaleColor(color, 0.45);
        var bright = lerpColor(color, 0xFFFFFF, 0.3);
        var bands = 5;
        for (var i = 0; i < bands; i++) {
            var t = i / (bands - 1.0);
            dc.setColor(lerpColor(dark, bright, t), Graphics.COLOR_TRANSPARENT);
            lancePoly(dc, cx, cy, dx, dy, px, py, innerR, shoulder, length, hw * (1.0 - 0.85 * t));
        }
    }

    //! Fill a tapered quad along a hand: radius r0..r1 with half-width hw0 at the
    //! inner end and hw1 at the outer end. Integer points so fillPolygon fills.
    private function handRect(dc as Graphics.Dc, cx as Number, cy as Number,
            dx as Float, dy as Float, px as Float, py as Float,
            r0 as Float, r1 as Float, hw0 as Float, hw1 as Float) as Void {
        var ax = cx + r0 * dx;
        var ay = cy + r0 * dy;
        var bx = cx + r1 * dx;
        var by = cy + r1 * dy;
        dc.fillPolygon([
            [(ax + px * hw0).toNumber(), (ay + py * hw0).toNumber()],
            [(bx + px * hw1).toNumber(), (by + py * hw1).toNumber()],
            [(bx - px * hw1).toNumber(), (by - py * hw1).toNumber()],
            [(ax - px * hw0).toNumber(), (ay - py * hw0).toNumber()]
        ]);
    }

    //! Scale an 0xRRGGBB colour's channels by f (for the dark band of the metal fill).
    private function scaleColor(c as Number, f as Float) as Number {
        var r = (((c >> 16) & 0xFF) * f).toNumber();
        var g = (((c >> 8) & 0xFF) * f).toNumber();
        var b = ((c & 0xFF) * f).toNumber();
        return (r << 16) | (g << 8) | b;
    }

    //! Per-channel lerp between two 0xRRGGBB colours (t in 0..1).
    private function lerpColor(ca as Number, cb as Number, t as Float) as Number {
        var r = (((ca >> 16) & 0xFF) + (((cb >> 16) & 0xFF) - ((ca >> 16) & 0xFF)) * t).toNumber();
        var g = (((ca >> 8) & 0xFF) + (((cb >> 8) & 0xFF) - ((ca >> 8) & 0xFF)) * t).toNumber();
        var b = ((ca & 0xFF) + ((cb & 0xFF) - (ca & 0xFF)) * t).toNumber();
        return (r << 16) | (g << 8) | b;
    }

    //! Fill a 5-point lance: flat base (half-width hw) from r0 to the shoulder rs,
    //! then converging to a point at the tip rt. Integer points for fillPolygon.
    private function lancePoly(dc as Graphics.Dc, cx as Number, cy as Number,
            dx as Float, dy as Float, px as Float, py as Float,
            r0 as Float, rs as Float, rt as Float, hw as Float) as Void {
        var a0x = cx + r0 * dx;
        var a0y = cy + r0 * dy;
        var sx = cx + rs * dx;
        var sy = cy + rs * dy;
        var tx = cx + rt * dx;
        var ty = cy + rt * dy;
        dc.fillPolygon([
            [(a0x + px * hw).toNumber(), (a0y + py * hw).toNumber()],
            [(sx + px * hw).toNumber(), (sy + py * hw).toNumber()],
            [tx.toNumber(), ty.toNumber()],
            [(sx - px * hw).toNumber(), (sy - py * hw).toNumber()],
            [(a0x - px * hw).toNumber(), (a0y - py * hw).toNumber()]
        ]);
    }

    function onEnterSleep() as Void {
        _isSleeping = true;
        _sleepCbMs = System.getTimer();
        _fastRunStartMs = -1;  // break the awake fast run so the post-sleep burst can't re-wake
        _tentativeWake = false;
        WatchUi.requestUpdate();
    }

    function onExitSleep() as Void {
        _isSleeping = false;
        _sleepCbMs = System.getTimer();
        _deferBake = true;  // keep the first post-wake moon bake off this frame
        _fastRunStartMs = -1;
        _tentativeWake = false;  // a real callback confirms the wake outright
        WatchUi.requestUpdate();
    }
}
