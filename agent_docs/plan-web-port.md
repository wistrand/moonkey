# Plan: HTML + SVG port of the watchface rendering

Goal: a browser rendering of the Moonkey face, driven by mock data sources, living in
`docs/` (GitHub Pages). No dependencies, no build step, ES modules. Primary value is a
live settings playground: every one of the 45 `properties.xml` settings previewable
without installing the app, plus a time scrubber and a location picker to exercise the
moon phase/tilt/rise-set across a month (painful in the simulator today).

**Status: done and confirmed in a browser** (2026-07-16). `docs/live/` renders the face from
`index.html`, with all 45 settings, a time scrubber, and mock data. The astronomy is verified
against `solunar`, the moon shading numerically against a port of `bakeMoon`, and the draw path
runs clean under a fake DOM in node (145 elements, no NaN coordinates). One round of visual
correction was needed: the vector-font size (see Fonts).

Still open:
- The five PNGs in `docs/live/` are **copies** of `resources/drawables/` with nothing keeping
  them in sync. A `make` target, or inline them as base64.
- Drift: this is a second implementation of the drawing code. See Architecture.

## Running it locally

**A web server is required.** ES modules are blocked over `file://` by CORS, so opening
`docs/live/index.html` directly renders nothing (the console shows a module load error). No
build step, but not double-clickable either. From the repo root:

```bash
python -m http.server -d docs/live 8090     # then open http://localhost:8090/
```

GitHub Pages serves `docs/` over HTTP, so the published page has no such problem.

## Constraints

| Constraint         | Consequence                                                            |
| ------------------ | ---------------------------------------------------------------------- |
| ES modules         | Relative imports need explicit `.js`; `file://` blocks them, so local dev needs a server (see Running it locally). Pages serves `docs/` fine. |
| No build step      | No transpile, no bundler. Source is what ships.                        |
| No dependencies    | No npm. Fonts load remotely from Google Fonts (allowed); images are copied assets. |
| Lives in `docs/`   | Pages publishes only `docs/`, so `../resources/` does not resolve. Assets must be copied in. |

`docs/index.html` is the existing landing page (9 KB, with the `make gallery` screenshots).
The port goes in `docs/live/` and must not collide with it.

## Architecture: a Dc shim over SVG

**Do not design an SVG scene graph.** Implement Monkey C's `Graphics.Dc` interface over
SVG: `setColor`, `setPenWidth`, `clear`, `drawLine`, `drawArc`, `fillPolygon`, `fillCircle`,
`drawCircle`, `fillRectangle`, `drawText`, `drawRadialText`, `getTextWidthInPixels`,
`getFontHeight`, `drawBitmap`. Each call appends an element to a `<g>` that is cleared per
frame.

`AnalogView.mc` then ports line by line: strip the `as Type` annotations, `var` stays `var`,
`private function` becomes `function`. Function names and structure survive, so the JS can be
diffed against the `.mc` when the watchface changes. That matters: the port is a second
implementation with no shared source of truth, and **drift is the main long-term cost**
(~1200 lines of drawing logic). The shim (~250 lines) buys a mechanical port instead of a
redesign.

Performance is a non-issue: ~200 elements per frame at 1 Hz, about a millisecond to rebuild.

Fix the canvas at **390x390** (marq2aviator) so `REF_RADIUS = 195` is exact and every
hardcoded offset (`cy - 16`, `cy + 22`) lands where it was tuned. `viewBox="0 0 390 390"`
then scales crisply to any display size, which is the main thing SVG buys over canvas.

### Primitive mapping

| Monkey C                    | SVG                                                             |
| --------------------------- | --------------------------------------------------------------- |
| `drawLine`                  | `<line>` + `stroke-width` (from `setPenWidth`)                   |
| `fillPolygon`               | `<polygon>` (no integer-point restriction in SVG)                |
| `fillCircle` / `drawCircle` | `<circle>` with `fill` / `stroke`                                |
| `fillRectangle`             | `<rect>`                                                         |
| `drawText` + justify        | `<text>` + `text-anchor` / `dominant-baseline`                   |
| `drawArc`                   | `<path>` with `A` (see below); `0..360` becomes `<circle>`       |
| `drawRadialText`            | `<textPath>` on a circular path, `startOffset="50%"`             |
| `drawBitmap`                | `<image>`                                                        |
| `setStroke(AARRGGBB)`       | `stroke` + `stroke-opacity` (only used by the moon, rewritten)   |

**`drawArc` helper.** CIQ degrees are counter-clockwise from 3 o'clock, so the point at angle
`d` is `(cx + r*cos d, cy - r*sin d)`. `ARC_CLOCKWISE` corresponds to SVG `sweep-flag=1`
(decreasing CIQ degrees). The large-arc flag falls out of the span. About 15 lines, and every
arc call site follows unchanged.

**`drawRadialText`.** `<textPath>` with `startOffset="50%"` and `text-anchor="middle"`; the
CW/CCW distinction becomes the path's sweep direction. It will not match the device's glyph
placement exactly. The code already compensates for the inside/outside baseline difference
with `rBot`, so tuning by eye is expected.

## The moon: a blurred overlay path, not a mask

The scanline loop has a closed form. `termX = +/- hw*cosp` with `hw = sqrt(r^2 - y^2)` means
the terminator is exactly the ellipse `x = cosp*sqrt(r^2 - y^2)`, semi-axes `r*|cosp|` and `r`.
The 6-step ramp (`maxA = 175`, `band = r*0.16`) is a hand-rolled approximation of a blurred
edge, so `feGaussianBlur` does the job directly and follows the curve for free:

```
<g clip-path="url(#disc)">
  <image href="moon.png" width="78" height="78"/>
  <path d="<terminator arc> + <closure past the rim>" fill="#000" fill-opacity="0.686"
        filter="url(#soft)"/>
</g>
```

At `radius = 195`: `r = radius*0.20 = 39`, `d = 78`, `band = 6.24`, alpha `175/255 = 0.686`,
**`stdDeviation = band/2 = r*0.08 ~= 3.1`**. Rotation is `transform="rotate()"` on the group.
**CIQ's `AffineTransform.rotate` and SVG's `rotate()` are both clockwise in y-down**, so the
`tilt` expression carries over unchanged.

**Spike result (2026-07-16).** Verified in node against an exact port of `bakeMoon`'s shading
loop, comparing alpha fields over the disc across 16 phases (no renderer needed: the question
is whether a Gaussian reproduces the 6-step ramp, which is numerical). Mean error **~1.5% of
full alpha at every phase**, so the ellipse identity and the blur both hold. `sigma` swept
2.6-5.4: the optimum is **~3.2 (band/2)**, mean error 2.59/175; the analytically derived 4.16
(from `1.5*sigma ~= band`) gives 3.17/175, slightly wide. Two apparent large max-errors are
artifacts of the *reference*, not the candidate, and can be ignored:
- **130/175 at `(0, +/-r)`**: `bakeMoon` skips scanlines with `hw < 1.0`, which at `r = 39` is
  only the single rows `y = +/-39`, leaving a 1-pixel nick unshaded at the poles.
- **92/175 at exactly phase 0.50**: `bakeMoon`'s `if (uRim <= 0.0) continue` fires only at
  exactly `cosp = -1`, so the reference is discontinuous in phase there. The blur is smooth
  across it, which is better.

Three details make it work:

- **Close the path outside the rim.** The terminator arc's endpoints are `(s*u, +/-r)`, which at
  `u = 0` are the disc's poles. Closing along `y = +/-r` is tangent to the disc there and the blur
  feathers into the crescent tips. Jog to `y = +/-(r + slack)` first, then across to a far edge at
  `x = s*3r`. Then the only boundary inside the disc is the terminator: rim stays hard, terminator
  goes soft.
- **`rx = 0` at the quarters is benign.** The SVG spec degenerates a zero-radius arc to a straight
  line between the endpoints, which is exactly the correct terminator at quarter phase. This is
  normally the classic moon-phase-SVG bug; this construction gets it right for free.
- **Sweep flag flips through the quarters**: `sweep = (sigma*cosp > 0) ? 1 : 0`.

### Why not `<mask>`

A mask works but is not fewer moving parts, and has one trap:

- **`mask-type="alpha"` cannot express this.** Source-over alpha accumulates
  (`as + ad*(1-as)`), so a 0.686 shadow painted over a white disc composites back to 1.0.
  Painting over cannot reduce alpha. Every region would have to be disjoint, which means
  computing strip geometry with `fill-rule="evenodd"` instead of just blurring.
- **`mask-type="luminance"` does work** (white disc, blurred black over it gives luminance
  0.314), a clean 3-element def. But mask luminance has an sRGB-vs-linearRGB history: SVG 1.1
  specified linearRGB, CSS Masking specifies sRGB. Under linearRGB, grey 80 becomes ~0.07
  instead of 0.314 and the moon goes nearly black. Pin with `color-interpolation="sRGB"` and
  verify in all three engines.

The mask's structural advantage (clipping the square PNG to a disc so draw ordering stops
mattering) is worth nothing here: **all five images have opaque black corners with a
disc-shaped subject** (verified), and the moon draws first onto a black background, so the
clip is a no-op. The overlay is the literal transliteration of what the watch does, has no
colorspace ambiguity, and is one element shorter.

**Fallback if pixel-exact banding is ever wanted** over a smooth blur: 8 disjoint `evenodd`
strips between horizontally translated copies of the terminator ellipse (iso-`u` curves are
translates, since `u` is a horizontal offset), each clipped to the disc, no filter.

## Fonts

`RobotoCondensedBold` is the actual device face and Roboto Condensed is on Google Fonts, so a
remote `<link>` gets closer to the device than any local stack. Weight 700.

Sizes at `viewBox` 390 come straight from `ensureVectorFont` (`scale = 1.0`):

| Role                    | Size |
| ----------------------- | ---- |
| `_vectorFont` (radial)  | 33   |
| `_valueFont` (TINY)     | 39   |
| `_xtinyFont` (XTINY)    | 29   |
| `_labelFont` (labels)   | 23   |

- **Gate the first render** on `document.fonts.load('700 29px "Roboto Condensed"')`, not
  `fonts.ready` (which resolves before a font nothing has requested yet). Layout is driven by
  measured text, so a late webfont renders the first frames in a fallback at wrong positions.
- `getTextWidthInPixels` becomes `getComputedTextLength()` (forces a sync reflow; fine at 1 Hz)
  or a hidden canvas `measureText`.
- **CIQ's `:size` is a rendered height; CSS `font-size` is the em box.** This is the one thing
  to get right, and it is not the same quantity. Roboto Condensed's box is
  (1900 + 500) / 2048 = **1.172 em**, so asking CSS for `font-size: 29px` yields text 34 px
  tall, about **17% too big**. The shim converts: `cssPx = size / boxRatio`, with `boxRatio`
  measured off the loaded font rather than hardcoded, so changing `FONT_FAMILY` cannot
  silently break it.

  | role   | CIQ size | CSS px | getFontHeight |
  | ------ | -------- | ------ | ------------- |
  | label  | 23       | 19.63  | 23            |
  | xtiny  | 29       | 24.75  | 29            |
  | radial | 33       | 28.16  | 33            |
  | value  | 39       | 33.28  | 39            |

  **This is already measured on-device**, in [font-sizing.md](font-sizing.md): MARQ 2 "renders
  xtiny/tiny at **29/39** -- identical to its bitmap reference", and "the sim's `getVectorFont`
  rendered at the exact requested px". So `getFontHeight(getVectorFont(:size => n)) == n`: the
  requested size *is* the height. That is why the table's third column is an identity, and it
  is the property the shim reproduces by dividing out the em ratio. (font-sizing.md's caveat
  "if a future device's `getVectorFont(:size)` isn't 1:1, add a per-face size offset" is the
  same statement.)

  Got wrong first time round (em-sizing, giving 34/46/27/39) and caught by eye in the browser;
  the answer was in font-sizing.md the whole time. It matters twice over, because
  `getFontHeight` also feeds `rBot`, `drawPersianSmall`, `drawStepsHr`, `drawWeatherInline`,
  and `drawCardinalComp` -- so the error moved the layout offsets as well as the glyphs.

`TEXT_JUSTIFY_VCENTER` centers on the font box; `dominant-baseline` varies subtly by browser.
Expect a few pixels of drift. Pixel-identical to sim screenshots is not achievable.

## Sunrise/sunset

There is nothing to port literally: the view calls `Weather.getSunrise`/`getSunset`, a device
API, and the day/night arc, the N/S markers, and `sunText` all depend on it. But
`Astro.moonRiseSet` + `horizonCross` + `moonEqAt` is the right template, already iterated and
already verified against `solunar`. Swap in `sunRaDec`, use `h0 = -0.833 deg` (refraction 34'
plus semidiameter 16') instead of the moon's `+0.125`, and `rate ~= 15.0` deg/hr instead of
14.492. About 40 lines. Parameterize `horizonCross` with the ephemeris function rather than
hardcoding `moonEqAt`.

- **Return unix seconds, not local hours.** `drawDayNightArc` and `sunText` consume `Moment`s and
  call `localHour()` on them. Returning `dd*86400 + 946728000` keeps those call sites
  transliteration-identical.
- **Seed the solve at local noon, not `now`.** Same failure mode as the moon dot's
  "after-midnight backward hop" (see CLAUDE.md): Newton seeded at `now` converges to the
  *nearest* transit, which flips to tomorrow's after local midnight. The day/night arc would not
  care (it takes only the hour-of-day), but `sunText` compares
  `nowSec > sunrise.value() && nowSec < sunset.value()` and would silently pick the wrong event.
  Seeding at today's local noon gives today's events deterministically.
- **Polar day/night already works**: `cosH0` out of range returns null, and the existing
  `sr == null` branches skip the daylight arc and the N/S markers and render `"--"`.
- Verify against `/usr/bin/solunar` per the project convention.

## What gets dropped

SVG is retained-mode and the browser has no 128 KB heap, so the entire performance layer goes:
`_radBuf`, `_radKey`, `_moonBuf`, `_gradArcs`, `_tickSin`/`_tickCos`, `_heartHx`/`_heartHy`,
`_deferBake`, and every pool-purge null guard. So does the cadence-recovery block
(`SILENCE_MS`/`CONFIRM_MS`/`RECOVER_MS`, ~60 lines inferring power mode from update timing) and
the `Complications` subscription plumbing. Roughly 600 lines. AOD collapses to a checkbox that
sets `_isSleeping`, which makes it easier to preview than the simulator does.

**One nuance:** `_moonBucket` and `_mrsBucket` are not purely perf caches. They also pin the
phase, tilt, and rise/set to the hour. Dropping the bucketing means they recompute per frame,
which is what a time scrubber wants (hourly steps in the tilt would read as stutter when
scrubbing), but it *is* a behavioural difference from the device. The port's moon tilt will not
match a sim screenshot to the degree.

## Traps

- **Integer division is the biggest silent-failure risk.** Monkey C truncates on integer
  operands; JS does not. `Cal.toJalali` has eight (`days / 12053`, `(gy2 + 3) / 4`, `days / 31`,
  ...), `Cal.weekday` has three (`yy/4 - yy/100 + yy/400`), and every `.toNumber()` on a float in
  `Astro` (`rev`, `localHourFromDd`, `moonEqAt`) truncates toward zero. Each needs `Math.trunc`.
  `toJalali` is pure integer arithmetic and will produce a confidently wrong Persian date rather
  than an obviously broken one.
- **Float precision inverts.** The integer-first Julian date and mod-360 GMST exist to survive
  32-bit floats. In JS doubles they are harmless, just unnecessary. Keep them: correct either
  way, and the diff against `Astro.mc` stays readable.
- **Assets.** Pages publishes only `docs/`, so the five PNGs (~107 KB) need copying into
  `docs/live/` with a `make` target to keep them in sync, or inlining as base64.

## File layout

```
docs/live/
  index.html        page shell, Google Fonts link, settings panel
  main.js           render loop, wires mocks + settings to the view
  dc.js             the Dc shim over SVG
  analog-view.js    transliteration of AnalogView.mc
  astro.js          transliteration of Astro.mc + sunRiseSet
  cal.js            transliteration of CalendarMath.mc
  mock.js           Activity, ActivityMonitor, Weather, Position, System, Time, Gregorian,
                    Application.Properties
  moon.png cat.png fox.png polarbear.png seal.png
```

## Phases

1. ~~**Spike the moon.**~~ **Done.** See the spike result above: approach confirmed,
   `sigma = band/2`.
2. ~~**`astro.js`/`cal.js`.**~~ **Done.** Ported with `Math.trunc` on every integer division;
   `sunRiseSet` added; verified against `solunar` (sun within 4 min everywhere, mostly 2).
   Turned up a latent epoch bug in `Astro.mc` and a convergence limit in `moonRiseSet`, both
   in [findings.md](findings.md).
3. ~~**Font heights.**~~ **Done** — and no measurement was needed:
   [font-sizing.md](font-sizing.md) already records that MARQ 2 renders the vector xtiny/tiny
   at 29/39, i.e. `getVectorFont(:size => n)` has height n. See Fonts. (The sim route was
   tried first and is blocked on this machine; that is in [findings.md](findings.md), but it
   was never needed.)
4. ~~**Dc shim + `analog-view.js`.**~~ **Done.** 2278 lines of Monkey C to ~1150 of JS, with
   the layers above dropped.
5. ~~**Mocks + settings panel.**~~ **Done** (`mock.js`, `main.js`). `applyProperties()` ported
   unchanged; the panel writes the same properties Garmin Connect would.
6. ~~**Time scrubber + location picker.**~~ **Done.** +/-30 days, so a full synodic month.

## Verifying without a browser

No browser is available in this environment, so verification is indirect. What is covered:
- Node runs the ES modules directly (module detection since Node 22.7, so **no `package.json`
  is needed** and none was added): `node --input-type=module -e 'import("./cal.js").then(...)'`.
- `cal.js` / `astro.js` against `solunar` and hand-computed values (2026-07-16 -> 25 Tir 1405).
- The moon shading numerically against a port of `bakeMoon`, rather than by rendering.
- The **whole draw path** via a fake DOM (`document.createElementNS` + a stubbed canvas for
  metrics): `onUpdate` emits 145 elements with no NaN/undefined/Infinity attributes, and the
  result serialises to an SVG file that `rsvg-convert` rasterises for a look at the geometry.
  Compared side by side against `docs/cfg-default.png`, the layout matches.

What it cannot cover, and needs a real browser:
- **`<textPath>` placement** for the four radial labels. librsvg 2.62 renders plain `<text>`
  but silently drops `<textPath>` (a known gap, not an href/xlink issue -- verified both
  ways), so the curved labels are absent from any local rasterisation. This is the single
  biggest unverified piece.
- **Real font metrics.** librsvg has no Roboto Condensed, so glyph widths and every
  text-width-dependent offset are approximated locally.
- The blur filter, the clip, and `mask`-vs-overlay compositing as browsers do them.

## Estimate

~2000 lines: shim 250, `astro.js` + `cal.js` 330 plus 40 for sunrise/set, `analog-view.js` ~1300
(from 2278), moon ~30, mocks + settings UI ~300.
