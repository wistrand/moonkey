// Toybox.Graphics shim over SVG: the Graphics namespace plus a Dc that emits SVG elements
// instead of rasterising. This exists so source/AnalogView.mc can be transliterated line by
// line (see agent_docs/plan-web-port.md) rather than redesigned as a scene graph. Keep the
// method names and semantics identical to Monkey C's Dc; the port's readability against the
// .mc depends on it.
//
// Immediate mode: every draw call appends an element to the frame group, which clear()
// empties. About 200 elements/frame at 1 Hz, roughly a millisecond.

var SVG_NS = 'http://www.w3.org/2000/svg';

// The device face. `RobotoCondensedBold` is what the watch resolves on MARQ 2 / fenix /
// FR965 / epix, so the page loads the same family from Google Fonts. All four of the .mc's
// vector fonts pass the same face list, so the first match (Bold) wins for all of them.
var FONT_FAMILY = '"Roboto Condensed", "Arial Narrow", sans-serif';
var FONT_WEIGHT = 700;

// --- Toybox.Graphics ------------------------------------------------------------------

// Bitmap-font roles. Only reachable if a vector font fails to resolve (roleFont's
// fallback); sizes are MARQ 2's measured getFontHeight values (REF_XTINY / REF_TINY).
var FONT_XTINY = { size: 29, bitmap: true };
var FONT_TINY = { size: 39, bitmap: true };

export var Graphics = {
  COLOR_TRANSPARENT: -1,
  COLOR_BLACK: 0x000000,
  COLOR_WHITE: 0xffffff,
  COLOR_DK_GRAY: 0x555555,
  COLOR_LT_GRAY: 0xaaaaaa,

  // Draw direction for drawArc. CIQ degrees are counter-clockwise from 3 o'clock, so
  // "clockwise" means walking from start to end by *decreasing* degrees.
  ARC_CLOCKWISE: 0,
  ARC_COUNTER_CLOCKWISE: 1,

  // drawText justification bits (CIQ's values).
  TEXT_JUSTIFY_LEFT: 0,
  TEXT_JUSTIFY_CENTER: 1,
  TEXT_JUSTIFY_RIGHT: 2,
  TEXT_JUSTIFY_VCENTER: 4,

  RADIAL_TEXT_DIRECTION_CLOCKWISE: 0,
  RADIAL_TEXT_DIRECTION_COUNTER_CLOCKWISE: 1,

  FONT_XTINY: FONT_XTINY,
  FONT_TINY: FONT_TINY,

  // Mirrors Graphics.getVectorFont({:face => [...], :size => n}). The browser has one
  // condensed face, so the face list collapses to FONT_FAMILY and only the size varies.
  getVectorFont: function (opts) {
    return { size: opts.size, vector: true };
  },
};

// 0xRRGGBB -> '#rrggbb'.
export function cssColor(c) {
  if (c === Graphics.COLOR_TRANSPARENT) return 'none';
  return '#' + (c >>> 0 & 0xffffff).toString(16).padStart(6, '0');
}

// CIQ's getVectorFont :size is the font's rendered HEIGHT; CSS font-size is the em box.
// Roboto Condensed's box is (1900 + 500) / 2048 = 1.172 em, so asking CSS for 29px gives
// 34px-tall text -- ~17% too big. Convert: cssPx = size / boxRatio.
//
// That :size means height (not em) is what makes the .mc's sizing coherent: REF_XTINY = 29
// is MARQ 2's *getFontHeight* of the bitmap FONT_XTINY, and ensureVectorFont builds a vector
// font at that size intending to match it. It also makes getFontHeight self-consistent --
// measuring the box of a font built this way returns the size it was asked for.
// Measured rather than hardcoded, so swapping FONT_FAMILY cannot silently break it.
var _boxRatio = null;

function boxRatio() {
  if (_boxRatio === null) {
    var ctx = measureCtx();
    ctx.font = FONT_WEIGHT + ' 100px ' + FONT_FAMILY;
    var m = ctx.measureText('Hg');
    _boxRatio = (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) / 100;
  }
  return _boxRatio;
}

// CIQ size -> CSS px.
function cssPx(font) {
  return Math.round(font.size / boxRatio() * 100) / 100;
}

function cssFont(font) {
  return FONT_WEIGHT + ' ' + cssPx(font) + 'px ' + FONT_FAMILY;
}

// Format a number for a path: round to 3 dp and never emit exponent notation. Also makes
// near-zero exactly zero, which matters at the quarters -- cos(pi/2) leaves rx at ~2.4e-15,
// and only an exact 0 triggers the SVG spec's "degenerate arc becomes a straight line", the
// rule the terminator relies on there.
function num(v) {
  var r = Math.round(v * 1000) / 1000;
  if (Object.is(r, -0)) r = 0;
  return String(r);
}

// --- Text metrics ---------------------------------------------------------------------
//
// Measured on a canvas rather than via getComputedTextLength(), which needs the element in
// the DOM and forces a sync reflow. Canvas and SVG share the browser's shaping, so widths
// agree. Cached per font+string; the strings repeat every frame.
//
// getFontHeight: the .mc's layout offsets ride on getFontHeight of a *vector* font, and CIQ
// does not document what it returns for one. Rather than invent a constant, this measures
// the font's own box (fontBoundingBoxAscent + Descent), which is what CIQ almost certainly
// reports too. For Roboto Condensed that ratio is (1900 + 500) / 2048 = 1.172 em, giving
// 34 px at size 29 -- and the one device data point in the repo agrees: font-sizing.md
// records fenix 8 (scalable TTF, unlike MARQ 2's bitmap) rendering FONT_XTINY at 34.
// So the roles resolve to roughly: label 23 -> 27, xtiny 29 -> 34, radial 33 -> 39,
// value 39 -> 46. Good enough to lay out against; confirm on-device if anything looks off.
//
// CAUTION: if the webfont has not loaded when the first measurement runs, this caches the
// fallback's metrics permanently. main.js must gate the first render on
// document.fonts.load(...); clearFontCaches() is the escape hatch if it ever races.

var _measureCtx = null;
var _widthCache = new Map();
var _metricCache = new Map();

function measureCtx() {
  if (_measureCtx === null) {
    _measureCtx = document.createElement('canvas').getContext('2d');
  }
  return _measureCtx;
}

// Drop cached metrics/widths/ratio (e.g. if measurement raced the webfont load).
export function clearFontCaches() {
  _widthCache.clear();
  _metricCache.clear();
  _boxRatio = null;
}

// [ascent, descent] of the font box, in px.
function fontMetrics(font) {
  var key = font.size;
  var hit = _metricCache.get(key);
  if (hit !== undefined) return hit;
  var ctx = measureCtx();
  ctx.font = cssFont(font);
  var m = ctx.measureText('Hg');
  var v = [m.fontBoundingBoxAscent, m.fontBoundingBoxDescent];
  _metricCache.set(key, v);
  return v;
}

// --- Dc -------------------------------------------------------------------------------

var _radialSeq = 0;

export class Dc {
  // `group` is the <g> that each frame's elements are appended to; width/height are the
  // dial size in user units (390x390 = marq2aviator, so REF_RADIUS = 195 is exact and the
  // .mc's hardcoded pixel offsets land where they were tuned).
  constructor(group, width, height) {
    this._g = group;
    this._w = width;
    this._h = height;
    this._fg = Graphics.COLOR_WHITE;
    this._bg = Graphics.COLOR_BLACK;
    this._pen = 1;
    this._backdrop = null;
  }

  // Web-only experiment hook (no Toybox counterpart): an image painted right after the
  // background on every clear(). See bg-pattern.js. null removes it.
  setBackdrop(href) { this._backdrop = href; }

  getWidth() { return this._w; }
  getHeight() { return this._h; }

  setColor(fg, bg) {
    this._fg = fg;
    this._bg = bg;
  }

  setPenWidth(w) { this._pen = w; }

  // Empties the frame and repaints the background. The .mc calls setColor(WHITE, BLACK)
  // then clear(), so the *background* colour is what lands.
  clear() {
    this._g.replaceChildren();
    _radialSeq = 0;
    if (this._bg !== Graphics.COLOR_TRANSPARENT) {
      var r = this._el('rect', { x: 0, y: 0, width: this._w, height: this._h,
        fill: cssColor(this._bg) });
      this._g.appendChild(r);
    }
    if (this._backdrop !== null) {
      this._add('image', { x: 0, y: 0, width: this._w, height: this._h, href: this._backdrop });
    }
  }

  _el(name, attrs) {
    var e = document.createElementNS(SVG_NS, name);
    for (var k in attrs) {
      if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
    }
    return e;
  }

  _add(name, attrs) {
    var e = this._el(name, attrs);
    this._g.appendChild(e);
    return e;
  }

  _stroke(extra) {
    var a = { stroke: cssColor(this._fg), 'stroke-width': this._pen, fill: 'none' };
    for (var k in extra) a[k] = extra[k];
    return a;
  }

  drawLine(x1, y1, x2, y2) {
    this._add('line', this._stroke({ x1: x1, y1: y1, x2: x2, y2: y2 }));
  }

  drawCircle(x, y, r) {
    this._add('circle', this._stroke({ cx: x, cy: y, r: r }));
  }

  fillCircle(x, y, r) {
    this._add('circle', { cx: x, cy: y, r: r, fill: cssColor(this._fg) });
  }

  fillRectangle(x, y, w, h) {
    this._add('rect', { x: x, y: y, width: w, height: h, fill: cssColor(this._fg) });
  }

  // The .mc passes integer points because CIQ's fillPolygon only fills with them (floats
  // render edges only). SVG has no such rule; the integers carry over harmlessly.
  fillPolygon(pts) {
    var d = pts.map(function (p) { return p[0] + ',' + p[1]; }).join(' ');
    this._add('polygon', { points: d, fill: cssColor(this._fg) });
  }

  // CIQ degrees: 0 at 3 o'clock, counter-clockwise positive, y-down screen.
  _pt(cx, cy, r, deg) {
    var a = deg * Math.PI / 180;
    return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
  }

  drawArc(cx, cy, r, dir, degStart, degEnd) {
    var cw = (dir === Graphics.ARC_CLOCKWISE);
    // Walking clockwise means decreasing CIQ degrees, which is SVG's positive sweep in a
    // y-down space; counter-clockwise is sweep 0.
    var span = cw ? (degStart - degEnd) : (degEnd - degStart);
    span = ((span % 360) + 360) % 360;
    if (span === 0) {
      // The .mc's 0..360 full-ring calls land here (and a whole turn can't be one A
      // command anyway).
      this.drawCircle(cx, cy, r);
      return;
    }
    var p0 = this._pt(cx, cy, r, degStart);
    var p1 = this._pt(cx, cy, r, degEnd);
    var large = span > 180 ? 1 : 0;
    var sweep = cw ? 1 : 0;
    var d = 'M ' + num(p0[0]) + ' ' + num(p0[1]) +
      ' A ' + num(r) + ' ' + num(r) + ' 0 ' + large + ' ' + sweep +
      ' ' + num(p1[0]) + ' ' + num(p1[1]);
    this._add('path', this._stroke({ d: d }));
  }

  getFontHeight(font) {
    var m = fontMetrics(font);
    return Math.round(m[0] + m[1]);
  }

  getTextWidthInPixels(text, font) {
    var key = font.size + ' ' + text;
    var hit = _widthCache.get(key);
    if (hit !== undefined) return hit;
    var ctx = measureCtx();
    ctx.font = cssFont(font);
    var w = ctx.measureText(text).width;
    _widthCache.set(key, w);
    return w;
  }

  // CIQ places `y` at the top of the font box, or at its centre with TEXT_JUSTIFY_VCENTER.
  // SVG places text on the alphabetic baseline, so convert explicitly rather than trusting
  // dominant-baseline, whose "middle"/"central" centre on the x-height or em box (neither is
  // CIQ's ascent-to-descent box) and which drifts between engines.
  drawText(x, y, font, text, justify) {
    var m = fontMetrics(font);
    var ascent = m[0], descent = m[1];
    var baseline = (justify & Graphics.TEXT_JUSTIFY_VCENTER)
      ? y + (ascent - descent) / 2
      : y + ascent;
    var anchor = 'start';
    if (justify & Graphics.TEXT_JUSTIFY_CENTER) anchor = 'middle';
    if (justify & Graphics.TEXT_JUSTIFY_RIGHT) anchor = 'end';
    var e = this._add('text', {
      x: x, y: baseline, fill: cssColor(this._fg),
      'font-family': FONT_FAMILY, 'font-size': cssPx(font), 'font-weight': FONT_WEIGHT,
      'text-anchor': anchor,
    });
    e.textContent = text;
    return e;
  }

  // Text along a circle of `radius` centred at (cx, cy), centred on `angleDeg`.
  // The path is started half a turn before the target angle and the text placed at
  // startOffset 50%, so the glyph run centres on angleDeg. Glyphs sit on the left of the
  // path's travel, which is why the .mc's clockwise (top) and counter-clockwise (bottom)
  // calls land outside and inside the baseline respectively; passing `radius` through
  // reproduces that, including the rTop/rBot compensation the .mc already applies.
  drawRadialText(cx, cy, font, text, justify, angleDeg, radius, dir) {
    if (text === null || text === undefined || text.length === 0) return;
    var cw = (dir === Graphics.RADIAL_TEXT_DIRECTION_CLOCKWISE);
    var step = cw ? -180 : 180;
    var sweep = cw ? 1 : 0;
    var a0 = angleDeg - step;              // start half a turn back, so 50% == angleDeg
    var p0 = this._pt(cx, cy, radius, a0);
    var p1 = this._pt(cx, cy, radius, a0 + step);
    var p2 = this._pt(cx, cy, radius, a0 + 2 * step);
    var d = 'M ' + num(p0[0]) + ' ' + num(p0[1]) +
      ' A ' + num(radius) + ' ' + num(radius) + ' 0 0 ' + sweep + ' ' + num(p1[0]) + ' ' + num(p1[1]) +
      ' A ' + num(radius) + ' ' + num(radius) + ' 0 0 ' + sweep + ' ' + num(p2[0]) + ' ' + num(p2[1]);
    var id = 'rt' + (_radialSeq++);
    this._add('path', { id: id, d: d, fill: 'none', stroke: 'none' });
    var t = this._add('text', {
      fill: cssColor(this._fg),
      'font-family': FONT_FAMILY, 'font-size': cssPx(font), 'font-weight': FONT_WEIGHT,
      'text-anchor': 'middle',
    });
    // SVG2 `href`, not `xlink:href`: xlink is deprecated, needs an xmlns:xlink declaration
    // to serialise, and every engine with ES modules supports plain href.
    var tp = this._el('textPath', { startOffset: '50%' });
    tp.setAttribute('href', '#' + id);
    tp.textContent = text;
    t.appendChild(tp);
  }

  // --- SVG-specific ------------------------------------------------------------------

  // The moon. This is the one place the port diverges structurally from the .mc: bakeMoon's
  // per-scanline shading plus a rotated blit collapses to an <image>, one blurred <path>,
  // and a rotate transform, so drawMoon/bakeMoon merge into this single call.
  //
  // The terminator has a closed form. bakeMoon shades at x = termX + shadowSign*u with
  // termX = +/-hw*cosp and hw = sqrt(r^2 - y^2), so the terminator is exactly the ellipse
  // x = cosp*sqrt(r^2 - y^2): semi-axes r*|cosp| and r. Its 6-step alpha ramp across +/-band
  // is a hand-rolled blurred edge, so feGaussianBlur reproduces it (verified in node against
  // a port of bakeMoon: ~1.5% mean error at every phase; see plan-web-port.md).
  //
  // phase: 0 new .. 0.5 full. tiltRad: the .mc's baked rotation. CIQ's AffineTransform.rotate
  // and SVG's rotate() are both clockwise in y-down, so it passes through unchanged.
  drawMoonDisc(cx, cy, r, phase, tiltRad, href) {
    var defs = this._add('defs', {});
    var clipId = 'moonClip';
    var blurId = 'moonBlur';

    var clip = this._el('clipPath', { id: clipId });
    clip.appendChild(this._el('circle', { cx: 0, cy: 0, r: r }));
    defs.appendChild(clip);

    // sigma = band/2 (band = r*0.16), the empirical best fit to bakeMoon's ramp.
    var filter = this._el('filter', {
      id: blurId, filterUnits: 'userSpaceOnUse',
      x: -2 * r, y: -2 * r, width: 4 * r, height: 4 * r,
      'color-interpolation-filters': 'sRGB',
    });
    filter.appendChild(this._el('feGaussianBlur', { stdDeviation: r * 0.08 }));
    defs.appendChild(filter);

    var g = this._add('g', {
      transform: 'translate(' + cx + ' ' + cy + ') rotate(' + (tiltRad * 180 / Math.PI) + ')',
    });
    var inner = this._el('g', { 'clip-path': 'url(#' + clipId + ')' });
    var img = this._el('image', {
      x: -r, y: -r, width: 2 * r, height: 2 * r,
      preserveAspectRatio: 'none',
    });
    img.setAttribute('href', href);
    inner.appendChild(img);
    inner.appendChild(this._el('path', {
      d: moonShadowPath(r, phase),
      fill: '#000',
      'fill-opacity': 175 / 255,          // bakeMoon maxA
      filter: 'url(#' + blurId + ')',
    }));
    g.appendChild(inner);
  }
}

// The unlit region: everything shadow-ward of the terminator, closed well outside the rim so
// that clipping to the disc leaves the rim hard and only the terminator soft. Local coords,
// disc centred on the origin.
export function moonShadowPath(r, phase) {
  var waxing = phase < 0.5;
  var cosp = Math.cos(2 * Math.PI * phase);
  var s = waxing ? -1 : 1;          // bakeMoon shadowSign: which side of the terminator is dark
  var sigma = waxing ? 1 : -1;      // bakeMoon termX = sigma * cosp * hw
  var rx = r * Math.abs(cosp);
  // The terminator bulges toward +x when sigma*cosp > 0; SVG sweep 1 runs from the top pole
  // through +x. At the quarters rx is 0 and the spec degenerates the arc to a straight line
  // between the endpoints, which is exactly the correct terminator there.
  var sweep = (sigma * cosp > 0) ? 1 : 0;
  var slack = r * 0.5;   // keep the closure's corners clear of the disc's poles, where the
                         // terminator meets the rim and a corner would feather into the cusps
  var far = s * 3 * r;
  var yo = r + slack;
  return 'M 0 ' + num(-yo) +
    ' L 0 ' + num(-r) +
    ' A ' + num(rx) + ' ' + num(r) + ' 0 0 ' + sweep + ' 0 ' + num(r) +
    ' L 0 ' + num(yo) +
    ' L ' + num(far) + ' ' + num(yo) +
    ' L ' + num(far) + ' ' + num(-yo) +
    ' Z';
}
