// A dark background of tight level lines that keep clear of the data fields. Rendered per
// pixel. In the web port it goes into an offscreen canvas and is handed to the Dc shim as
// a backdrop image (dc.setBackdrop), so analog-view.js is untouched. For the watch,
// scripts/gen-backdrop.mjs runs renderPatternPixels() under node and writes the PNGs in
// resources-backdrop/ (`make backdrop`); the watch cannot compute this itself.
//
// Each data field is an "obstacle" with a signed distance function. A scalar field psi is
// built from those distances and its level lines psi = n * spacing are drawn anti-aliased.
// Two things keep the lines off the fields: psi is built so its level lines wrap around the
// obstacles, and the line brightness fades to zero within `clearance` of any obstacle.
//
// Modes:
//   contours   psi = smooth minimum of the obstacle distances -> evenly spaced halos around
//              each field that merge between fields (equipotentials around conductors).
//   potential  psi = sum of log(distance) -> true 2D electrostatic equipotentials; the
//              lines crowd toward the fields and open up in the gaps.
//   flow       parallel lines at `angle`, pulled to a constant on each obstacle so they part
//              and pass around it (streamlines around bodies).
//   waves      rows of small waves (dive-watch dial), deflected the same way.
//
// Colour: only the lines are coloured (`color`, from PALETTE); the dial stays black.

var SS = 2; // supersampling: canvas pixels per dial unit

// [name, line colour]. The dial itself stays black. 'Accent' is filled in by the caller.
export var PALETTE = [
  ['Grey', 0xffffff],
  ['Accent', null],
  ['Diver navy', 0x3558b8],
  ['Midnight blue', 0x24408f],
  ['Teal', 0x35aab4],
  ['Forest green', 0x46a060],
  ['Burgundy', 0xb8465a],
  ['Bronze', 0xc08a3e],
  ['Purple', 0xbb66ff],
  ['Slate', 0x7388a0],
  ['Graphite', 0x8a8a8a],
];

// --- obstacles ------------------------------------------------------------------------
// Coordinates are dial units relative to the centre, y down. R is the content radius.

function disc(x, y, r) {
  return { cx: x, cy: y, dist: function (px, py) { return Math.hypot(px - x, py - y) - r; } };
}

function capsule(x1, y1, x2, y2, r) {
  var dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  return {
    cx: (x1 + x2) / 2, cy: (y1 + y2) / 2,
    dist: function (px, py) {
      var t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      return Math.hypot(px - x1 - t * dx, py - y1 - t * dy) - r;
    },
  };
}

// A thick arc: centre angle `deg` (counter-clockwise from 3 o'clock, as drawRadialText),
// +/- `half` degrees, on radius `ra`, thickness radius `th`.
function arc(deg, half, ra, th) {
  var a = deg * Math.PI / 180, h = half * Math.PI / 180;
  var e1x = ra * Math.cos(a - h), e1y = -ra * Math.sin(a - h);
  var e2x = ra * Math.cos(a + h), e2y = -ra * Math.sin(a + h);
  return {
    cx: ra * Math.cos(a), cy: -ra * Math.sin(a),
    dist: function (px, py) {
      var d = Math.atan2(-py, px) - a;
      d = Math.atan2(Math.sin(d), Math.cos(d)); // wrap to [-pi, pi]
      var core;
      if (Math.abs(d) <= h) {
        core = Math.abs(Math.hypot(px, py) - ra);
      } else {
        core = Math.min(Math.hypot(px - e1x, py - e1y), Math.hypot(px - e2x, py - e2y));
      }
      return core - th;
    },
  };
}

// The field layout of AnalogView (fractions of the content radius). Fields switched off in
// the app settings (-2) drop out, so the lines close over the freed space.
function obstacles(R, props) {
  var off = function (key) { return props[key] === -2; };
  var o = [];
  o.push(disc(0, 0, 0.43 * R));                                     // moon + day/night ring
  if (!off('compN')) o.push(capsule(0, -0.66 * R, 0, -0.55 * R, 0.14 * R));
  if (!off('compS')) o.push(capsule(0, 0.56 * R, 0, 0.67 * R, 0.14 * R));
  if (!off('compW')) o.push(capsule(-0.84 * R, 0, -0.56 * R, 0, 0.13 * R));
  if (!off('compE')) o.push(capsule(0.54 * R, 0, 0.82 * R, 0, 0.14 * R));
  if (!off('compNE')) o.push(arc(45, 22, 0.875 * R, 0.07 * R));
  if (!off('compNW')) o.push(arc(135, 24, 0.875 * R, 0.07 * R));
  if (!off('tz')) o.push(arc(225, 24, 0.875 * R, 0.07 * R));
  if (!off('compSE')) o.push(arc(315, 22, 0.875 * R, 0.07 * R));
  return o;
}

function smoothstep(a, b, x) {
  if (b <= a) return x >= b ? 1 : 0;
  var t = (x - a) / (b - a);
  t = t < 0 ? 0 : (t > 1 ? 1 : t);
  return t * t * (3 - 2 * t);
}

// --- render ---------------------------------------------------------------------------

// opts: { mode, spacing, level, clearance, angle, color, scale, lineWidth }
//   spacing/clearance in dial units, level = peak grey 0..255 (scales `color`),
//   color = 0xRRGGBB tint, scale = content scale (0.94 with "ticks outside arcs").
//   lineWidth in dial units (default 1).
// Returns a PNG data URL of size x size dial units.
export function renderPattern(size, props, opts) {
  var px = renderPatternPixels(size, props, opts);
  var canvas = document.createElement('canvas');
  canvas.width = px.width;
  canvas.height = px.width;
  var ctx = canvas.getContext('2d');
  var img = ctx.createImageData(px.width, px.width);
  img.data.set(px.data);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

// The DOM-free core: returns { width, data } with data = RGBA bytes of a width x width
// image, width = size * SS (2x supersampled).
export function renderPatternPixels(size, props, opts) {
  var W = size * SS;
  var data = new Uint8ClampedArray(W * W * 4);

  var half = size / 2;
  var R = half * (opts.scale || 1);
  var rim = 0.955 * R;          // gradient arcs / tick track start here
  var obs = obstacles(R, props);
  var n = obs.length;
  var mode = opts.mode;
  var k = 0.07 * R;             // smooth-min / deflection falloff
  var ang = (opts.angle || 0) * Math.PI / 180;
  var ax = -Math.sin(ang), ay = Math.cos(ang); // unit normal of the flow lines

  // Constant each obstacle pulls psi toward (flow / waves).
  var cval = new Array(n);
  for (var i = 0; i < n; i++) {
    cval[i] = obs[i].cx * ax + obs[i].cy * ay;
  }

  var psi = new Float32Array(W * W);
  var dmin = new Float32Array(W * W);
  var d = new Float64Array(n);

  for (var py = 0; py < W; py++) {
    var y = (py + 0.5) / SS - half;
    for (var px = 0; px < W; px++) {
      var x = (px + 0.5) / SS - half;
      var r = Math.hypot(x, y);
      var dRim = rim - r;
      var m = dRim;
      for (var j = 0; j < n; j++) {
        d[j] = obs[j].dist(x, y);
        if (d[j] < m) m = d[j];
      }
      var idx = py * W + px;
      dmin[idx] = m;
      var v;
      if (mode === 'contours') {
        var s = Math.exp(-Math.max(dRim, 0) / k);
        for (j = 0; j < n; j++) s += Math.exp(-Math.max(d[j], 0) / k);
        v = -k * Math.log(s);
      } else if (mode === 'potential') {
        v = Math.log(Math.max(dRim, 1) / R);
        for (j = 0; j < n; j++) v += Math.log(Math.max(d[j], 1) / R);
        v *= 0.12 * R;
      } else {
        var base = x * ax + y * ay;
        if (mode === 'waves') {
          // Along-line coordinate; alternate rows are half a wavelength out of phase.
          var along = x * ay - y * ax;
          var lam = opts.spacing * 5;
          // Phase advances by pi per line spacing (continuously, so psi stays smooth).
          base += opts.spacing * 0.2 * Math.sin(2 * Math.PI * along / lam
            + Math.PI * base / opts.spacing);
        }
        var sw = 0, sc = 0;
        for (j = 0; j < n; j++) {
          var w = Math.exp(-Math.max(d[j], 0) / k);
          sw += w;
          sc += w * (cval[j] - base);
        }
        v = base + sc / Math.max(1, sw);
      }
      psi[idx] = v;
    }
  }

  var sp = opts.spacing;
  var cr = (opts.color >> 16) & 255, cg = (opts.color >> 8) & 255, cb = opts.color & 255;
  var lvl = opts.level / 255;
  var lw = (opts.lineWidth || 1.0) * SS; // line width in canvas pixels

  for (py = 0; py < W; py++) {
    for (px = 0; px < W; px++) {
      idx = py * W + px;
      var o4 = idx * 4;
      data[o4 + 3] = 255;
      var mask = smoothstep(0, opts.clearance, dmin[idx]);
      if (mask <= 0 || px === 0 || py === 0 || px === W - 1 || py === W - 1) continue;
      // Gradient of psi per dial unit (central differences).
      var gx = (psi[idx + 1] - psi[idx - 1]) * SS / 2;
      var gy = (psi[idx + W] - psi[idx - W]) * SS / 2;
      var g = Math.hypot(gx, gy);
      if (g < 1e-4) continue;
      var f = psi[idx] / sp;
      f = Math.abs(f - Math.round(f)) * sp / g * SS; // canvas px to the nearest level line
      var a = lw / 2 + 0.5 - f;
      if (a <= 0) continue;
      if (a > 1) a = 1;
      // Fade where lines would pack tighter than ~2 dial units (moire) or psi goes flat.
      a *= smoothstep(1.2, 2.4, sp / g) * smoothstep(0.03, 0.12, g);
      // Soft large-scale gradient: brighter toward the upper left, dimmer lower right.
      var x2 = (px + 0.5) / SS - half, y2 = (py + 0.5) / SS - half;
      var shade = 0.6 - 0.4 * (x2 + y2) / (1.414 * R);
      a *= mask * shade * lvl;
      data[o4] = cr * a;
      data[o4 + 1] = cg * a;
      data[o4 + 2] = cb * a;
    }
  }
  return { width: W, data: data };
}
