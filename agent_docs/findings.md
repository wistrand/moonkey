# Findings

Diagnostic findings worth keeping (gotchas that cost real time). See also
[finding-config.md](finding-config.md) for the configurability research.

## Simulator won't start on Manjaro (needs webkit2gtk **4.0**), and `make sim` hides it (2026-07-16)

**Symptom:** `make run` reported `loaded marq2aviator`, but `/tmp/monkeydo.log` only said
`Unable to connect to simulator.` `make sim` then said **"simulator already running"** while
no simulator was running.

**Diagnosis:** the real error is in `/tmp/ciqsim.log`:

```
bin/simulator: error while loading shared libraries: libwebkit2gtk-4.0.so.37:
cannot open shared object file: No such file or directory
```

The simulator is a wxWidgets/wxWebView app (the same reason its App Settings editor is a
`wxWebView` that POSTs to Garmin's web service). Manjaro ships **webkit2gtk-4.1** only; the 4.0
ABI was dropped from the repos, so the SDK's binary can't link. Symlinking 4.1 will not work:
different ABI. **The durable fix is the `../garmin-dev` container env** (ubuntu:22.04 image,
still ships 4.0; sim + screenshots verified in-container — see that repo's docs); the AUR
`webkit2gtk` (4.0) package is the native-host alternative (large source build, re-breaks on
ABI churn).

**Two traps around it:**
- **`make sim` lies.** Its `pgrep -f 'bin/simulato[r]'` matches the process that `setsid` has
  just spawned and which is about to die on the missing library, so a failed launch reports
  "already running". Always check the sim log before believing it (now `~/.cache/garmin-dev/<container>.sim.log`, host-visible; was `/tmp/ciqsim.log`).
- **The SDK ships no standalone font files** to measure as a fallback (device fonts live inside
  `<device>.bin`), so there is no way around the simulator for font metrics.

## `Astro.sunRaDec` feeds a J2000 day number into Schlyter's 1999-12-31 epoch (2026-07-16)

**Symptom:** found while porting the ephemeris to JS for the web port
([plan-web-port.md](plan-web-port.md)). A newly written sunrise/sunset solve, built on the
existing `sunRaDec`, ran **6 to 7 minutes early at every location and date** tested against
`solunar` (Gothenburg, Sydney, Tehran, Reykjavik, New York, Singapore x 4 dates).

**Diagnosis:** the bias had the same sign for sunrise *and* sunset, so it was a transit
error, not an `h0` (horizon altitude) error, which would move rise and set in opposite
directions. The computed transit landed on **mean** solar noon rather than **apparent**
solar noon, i.e. the equation of time was missing: the sun's position was that of the mean
sun. Cause: **Schlyter's day number `d` is 0 at 1999-12-31 00:00 UT, but `Astro.mc` passes
`daysSinceJ2000` (2000-01-01 12:00 UT)** into `sunRaDec`. That is a **1.5-day offset**, and
the mean anomaly advances 0.9856°/day, so the sun runs 1.48° ahead: 1.48/15 = **5.9 minutes
of RA**, matching the observed bias. Confirmed numerically: shifting `dd` by +1.5 d moves the
sun's RA by 6.06 min of time and brings its declination on 2026-07-16 from 21.56° to 21.32°
(the correct mid-July value). With the offset applied, the port's sunrise/sunset agrees with
`solunar` to **within 4 minutes everywhere, mostly within 2**.

**Why it never showed on the watch:** the `.mc` uses `sunRaDec` in only two places, and both
are insensitive to ~1.5° of sun position:
- `brightLimbTilt` — the bright-limb position angle is a *differential* between the sun and
  moon directions, so a small sun error barely moves it. This is why "tilt exact" verified.
- `_moonElongRad` — 1.5° of elongation is ~6 minutes of arc on the day/night ring, well under
  the moon dot's own radius.

Sun *times* on the watch come from `Weather.getSunrise`/`getSunset` (Garmin's own), so the
bug has no path to the display. It is latent, not visible.

**Status:** corrected in the port (`docs/live/astro.js`, `SCHLYTER_EPOCH_OFFSET`). **Not**
changed in `Astro.mc` — it would shift the baked moon tilt and the moon dot slightly, and
those are currently verified-correct against `solunar` as they stand. Fix there only
deliberately, and re-verify the tilt if so.

## `Astro.moonRiseSet`'s 2-iteration Newton does not converge from a distant seed (2026-07-16)

Found alongside the above. `moonRiseSet` seeds its transit solve at the caller's time and
runs the hour-angle Newton **twice**. When the seed is close to the transit that is plenty
(hence "matches `solunar` to ~1 min"), but when the seed is ~9-12 h away the two iterations
fall short. Gothenburg 2026-12-21 (true transit ~21:17, from solunar's 12:37 rise / 05:57
set):

| seed (local) | transit | rise  | set   |
| ------------ | ------- | ----- | ----- |
| 00:00-09:00  | 20:54   | 12:26 | 05:53 |
| 12:00-21:00  | 21:53   | 12:43 | 07:32 |

So moonset varies by ~1.6 h across the day for the same date. The view seeds at `Time.now()`
and the arc is read relative to now, so the error is smallest when it matters most, which is
why this never surfaced. Worth knowing before trusting the moon arc as an absolute time.
A third iteration would fix it cheaply (the solve is hourly, not per-frame).

## Simulator resets GPS to lat/lon = 180° after a restart → moon goes haywire (2026-06-07)

**Symptom:** after a few `make sim-restart` cycles, the moon tilt and moonrise/set looked wildly wrong ("off again"), with no code change to the moon math.

**Diagnosis (via a `System.println` in `drawMoon`):** `Position.getInfo().position.toRadians()` returned **lat/lon ≈ π rad = 180°** — an impossible latitude. The simulator had defaulted its simulated position to garbage after the restart. The ephemeris dutifully computed nonsense from it (`tilt=158°`, bogus rise/set). Re-setting a real position (Simulation → Position) restored it, and the values then matched `solunar` exactly (tilt 35.9° = independent Meeus; moonrise/set 01:36/11:32 vs solunar 01:35/11:31).

**Takeaways:**
- The moon math was never broken — **always re-set the sim position after a sim restart**, or the moon is garbage. A real watch never reports invalid coordinates.
- Added a guard: `observerLoc()` now **rejects `|lat| > ~90.5°`** → treated as no location → neutral moon instead of nonsense. Cheap defense against a bad/early fix.
- Debug `println` in a per-frame draw path is invaluable here (lands in `/tmp/monkeydo.log`) but **must be removed after** — this one also called `moonRiseSet()` every frame.

## Simulator persists app Properties in a `.SET` — new `properties.xml` defaults don't override it (2026-06-07)

**Symptom:** changed the `tz` default in `resources/settings/properties.xml` from `-1` to `2` (Stockholm) to test the offline `applyProperties()` path; rebuilt; the SW field still showed UTC.

**Diagnosis (via `System.println` in `applyProperties`, logged to `/tmp/monkeydo.log`):**
`Application.Properties.getValue("tz")` returned **`-1`**, not `2` — even though the freshly-built descriptor (`bin/moonkey-<dev>-settings.json`) correctly had `tz` `defaultValue: 2`. So `applyProperties()` was working; the *property value* it read was stale.

**Root cause:** the simulator persists each app's Properties in a binary store at
`/tmp/com.garmin.connectiq/GARMIN/APPS/SETTINGS/MOONKEY-<DEV>.SET` (keyed by the loaded `.prg` basename). It seeds that store from the compiled defaults **only when the `.SET` doesn't exist**. An earlier run had already seeded `tz = 0xFFFFFFFF` (-1); a new `properties.xml` default never overwrites an already-stored value — same semantics as a real device, where a default only applies if the user hasn't set the property.

**Fix / how to test default changes offline:** delete the persisted store, then reload:
```
rm -f /tmp/com.garmin.connectiq/GARMIN/APPS/SETTINGS/MOONKEY-<DEV>.SET
make run DEVICE=<dev>
```
After clearing, `getValue("tz")` returned `2` and `_tzStyle` became `2` (Stockholm) — confirming `applyProperties()` is correct.

**Related:** the sim's **App Settings Editor** is a `wxWebView` that POSTs the descriptor to Garmin's `appSettings2/sdk/input` and renders the returned form — it needs the IDE (VS Code) push *and* internet, and `monkeydo`/`make run` never hand it the descriptor (it reports "No settings file found"). Editing a `properties.xml` default + clearing the `.SET` is the only fully-offline way to exercise app settings in the sim. Details in [finding-config.md](finding-config.md#testing-app-settings-in-the-simulator).

## Watch face stuck in the low-power draw; and "low power" is a per-minute *burst*, not one tick (2026-06-10)

**Symptom:** on a real fenix 8 **not** in always-on, the face sometimes dropped to the sleeping variant and never came back — touch / wrist-move / buttons didn't restore it.

**Diagnosis:** `_isSleeping` is set only by `onEnterSleep`/`onExitSleep`, and there is **no API to query power mode** (neither `WatchFace` nor `DeviceSettings` exposes it — confirmed in the API docs/forums; `requiresBurnInProtection` is a static capability flag, not live state). A *dropped* `onExitSleep` (a documented AMOLED quirk — the wake-gesture setting can suppress it) therefore strands the flag, with nothing to clear it.

**Fix:** infer power mode from `onUpdate` **cadence** and self-correct. First attempt — "≥2 consecutive fast (<30 s-apart) updates ⇒ awake" — *broke AOD*: the face rendered the full awake variant (moon + frozen second hand) updating once a minute. Instrumenting (`System.println` → `/tmp/monkeydo.log`) showed why:
- awake ≈ **2 updates/sec**;
- the **sleep transition** fires a ~1.5 s burst of rapid updates (the `onEnterSleep` `requestUpdate` + stragglers);
- **steady low power is itself a ~1.5 s burst of ~3 updates each minute**, then a ~58 s gap — `654588,654665,656095` … then `714585,714671,716093` …

So *two* fast intervals occur **every minute**, not just at the transition; any small frame *count* trips. The discriminator is run **duration**: track the start of the consecutive-fast run (`_fastRunStartMs`) and only flip to awake if it lasts **≥5 s** — the per-minute burst (~1.5 s, then a >30 s gap that resets the run) never reaches it, a continuous awake stream does. `onEnterSleep` resets the run.

**Related (same fix set):** the **moon bake** was deferred off the first frame after a wake / cold start (`_deferBake`) — a cold bake (install: `_moonBuf == null`) on the wake frame can overrun the device's per-`onUpdate` budget and throttle back to low power, which *looks* like the stuck-sleep bug. See [architecture.md](architecture.md#always-on-aod) and [perf-analysis.md](perf-analysis.md#wake-frame-cost-not-steady-state).

**Correction (2026-12-08):** the "no API to query power mode" diagnosis above was wrong. `System.getDisplayMode()` (API 5.0.0, `DISPLAY_MODE_HIGH_POWER` / `LOW_POWER` / `OFF`) reports it, and every targeted device is on API 5.2 or later. The June research checked `WatchFace` and `DeviceSettings` and never listed the `System` module functions. The cadence inference could not fix the MARQ 3: with always-on enabled its stuck state (bright display, low-power draw) persisted until a menu round trip. `onUpdate` now sets `_isSleeping` from the display mode, with a 3 s grace after a sleep callback, and the cadence code is only a fallback. First on-device report on the MARQ 3 (sideloaded dev build): the face recovers. When a platform limit is claimed, grep the SDK's `doc/method_list.html` for the concept before accepting it.

## A stray top-level `resources/settings.xml` gets double-compiled and breaks the build (2026-06-10)

**Symptom:** after renaming a setting's `@Strings` id (splitting `smallValues` into `smallValuesN/S/E/W`), the build failed: `resources/settings.xml:75 … title resource ID '@Strings.setSmallValues' couldn't be found` — pointing at a file I never edited (the canonical one is `resources/settings/settings.xml`).

**Diagnosis:** there were **two** tracked settings files — `resources/settings/settings.xml` (canonical, what `scripts/gen-settings-doc.py` and CLAUDE.md reference) and a near-identical **`resources/settings.xml`** at the top level. The jungle's `base.resourcePath = resources` compiles **all** `*.xml` recursively, so both were compiled (the CIQ settings compiler tolerates duplicate `<setting>`s, so it had been silently building with both as long as they stayed in sync). The stray copy was left behind by a manual `make run`-with-overrides session; once the canonical file's strings were renamed, the stale copy's dangling `@Strings.setSmallValues` ref broke the build.

**Fix:** `git rm resources/settings.xml` — settings live **only** in `resources/settings/`. The current `simrun.sh`/`auto-shot.sh` (container env) only patch `resources/settings/properties.xml`, so they won't recreate it; the duplicate was a one-off. If you ever see settings behaving oddly or a phantom `@Strings`/`@Properties` error, check for a second settings file under `resources/` (`find resources -name '*.xml'`).

## Moon and sun ring referenced different locations in the sim (2026-06-11)

**Symptom:** with no GPS set in the simulator (its uninitialised GPS reports lat/lon = 180) but weather present, the moon's tilt/arc and the day/night sun ring disagreed — they were computed for different places (and `observerSouthern` could even land in a different hemisphere than the sun-ring markers).

**Diagnosis:** two location resolvers with different precedence. `sunLocation()` (sun ring, sunrise/sunset, markers) is **weather-first**, so in the sim it returned the weather observation point (`[38.855, -94.799]`). `observerLoc()` (moon, wind-barb hemisphere) was **GPS-first**, and the sim's GPS is a *non-null but garbage* `(180,180)` position — so `observerLoc` took it, **skipped its weather fallback** (that only ran when GPS was `null`), hit the `|lat| > 90.5°` guard, and substituted the fixed default (Gothenburg). Moon = Gothenburg, sun = weather point.

**Fix (#1 of the analysed options):** treat an out-of-range latitude the same as a missing fix at *each* step via a `locUnusable(loc)` helper. `observerLoc` is now GPS → `sunLocation()` (weather) → fixed default, each skipped when null/out-of-range. A garbage GPS now falls through to the **weather** location, so the moon shares the sun ring's location. Verified in-sim: `observerLoc` and `sunLocation` both return `[38.855, -94.799]`. Real-device behaviour is unchanged (valid GPS still wins). The fixed default was also moved to `57.6114/11.7858`.

**Refinement (don't lose the upright fallback):** the first cut funnelled *both* unusable cases (out-of-range *and* null) to Gothenburg, which made `observerLoc` never return null — so a real watch with no GPS *and* no weather would draw a fake Gothenburg-tilted moon instead of the neutral upright phase (the `moonTilt`/`moonRiseSet`/`observerSouthern` null guards became dead code). Now the two are distinguished: **out-of-range (the sim's 180 GPS) → Gothenburg** (sim-only), **genuinely null → null → upright phase**. So the sim convenience and the consistency fix are kept while the real-watch no-location behaviour is preserved.

## Moon position dot jumped ~50 min backwards "after midnight" (2026-06-12)

**Symptom:** fast-forwarding time in the sim, the moon position dot (its E-W separation from the sun, on the day/night ring) hopped backwards ~12 deg once a day, around "after midnight".

**Diagnosis:** the dot's angle used the moon's transit time (`now - transit_moon + transit_sun`). `Astro.moonRiseSet` finds the transit by Newton **seeded at `now`** with the hour angle wrapped to +/-12h, so `_mrsTransit` is the transit *nearest now*. When `now` crosses the moon's anti-transit (~12h25m after transit, which is near midnight when the moon transits around midday), the nearest transit flips to the next one and `_mrsTransit` jumps ~50 min (one lunar day, mod 24). The dot's gap is thus quantized to a daily transit value and steps ~50 min at the flip; on the ring that's a ~12 deg backward hop. (Real time: once a day, easy to miss; fast-forward made it obvious.)

**Fix:** drive the dot from the **RA elongation** instead. `_moonElongRad = normalize_to_+/-pi(moonRaDec[0] - sunRaDec[0])`, cached hourly in `ensureMrs`, geocentric (needs no location). The dot angle is `now*pi/12 - _moonElongRad`, so the gap to the now-pointer is the true moon-sun separation, smooth and continuous with no transit-flip. Same meaning as before (transit-time difference ~= RA difference), just not quantized to daily transit values. `_mrsTransit` was dropped from the view; the moon arc uses rise/set, not the transit.
