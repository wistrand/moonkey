// Port of source/Astro.mc (`module Astro`), plus the sunrise/sunset solve that the watch
// gets from the device `Weather` API and so has no Monkey C counterpart.
//
// Moon position is Meeus ch.47 principal terms (~0.02 deg); the sun is Schlyter low
// precision. Verified against the `solunar` ephemeris.
//
// PORT NOTES:
//  - Monkey C truncates on integer operands and `.toNumber()` truncates toward zero.
//    Every one of those is Math.trunc here.
//  - The integer-first Julian date and the mod-360 GMST reduction exist to survive 32-bit
//    floats on the watch. They are unnecessary in JS doubles but kept: correct either way,
//    and the diff against Astro.mc stays readable.
//  - `horizonCross` takes the ephemeris function as a parameter so the sun and the moon can
//    share it. In the .mc it hardcodes `moonEqAt`.

var J2000_UNIX = 946728000; // 2000-01-01 12:00 UTC

// Days since J2000 from a Unix-second count, epoch subtracted as integers first.
export function daysSinceJ2000(unixSec) {
  return (unixSec - J2000_UNIX) / 86400.0;
}

// Days since J2000 -> Unix seconds.
export function unixFromDd(dd) {
  return dd * 86400.0 + J2000_UNIX;
}

// Reduce an angle (degrees) to [0, 360).
export function rev(x) {
  var v = x - Math.trunc(x / 360.0) * 360.0;
  if (v < 0.0) { v += 360.0; }
  return v;
}

// Reduce an angle (degrees) to (-180, 180].
export function normDeg180(x) {
  var d = x;
  while (d > 180.0) { d -= 360.0; }
  while (d < -180.0) { d += 360.0; }
  return d;
}

// Meeus eccentricity factor E^|m| for the sun-anomaly (M) multiplier.
export function moonE(e, m) {
  if (m === 0) {
    return 1.0;
  }
  return (m === 1 || m === -1) ? e : e * e;
}

// Greenwich mean sidereal time (deg) at `ddv`, whole revolutions dropped from the
// integer-day term so the large product stays precise.
function gmstDeg(ddv) {
  var ddi = Math.trunc(ddv);
  return rev(280.46061837 + 0.98564736629 * ddi + 360.98564736629 * (ddv - ddi));
}

// Geocentric equatorial moon coordinates [RA, Dec] in radians, Meeus ch.47 principal
// terms. ecl = obliquity (radians).
export function moonRaDec(dd, ecl) {
  var rad = Math.PI / 180.0;
  var t = dd / 36525.0; // Julian centuries since J2000
  var lp = rev(218.3164477 + 481267.88123421 * t - 0.0015786 * t * t);
  var d = rev(297.8501921 + 445267.1114034 * t - 0.0018819 * t * t);
  var m = rev(357.5291092 + 35999.0502909 * t - 0.0001536 * t * t);
  var mp = rev(134.9633964 + 477198.8675055 * t + 0.0087414 * t * t);
  var f = rev(93.2720950 + 483202.0175233 * t - 0.0036539 * t * t);
  var e = 1.0 - 0.002516 * t - 0.0000074 * t * t;
  // [coef (1e-6 deg), D, M, M', F] -- longitude (47.A) then latitude (47.B).
  var lt = [
    [6288774, 0, 0, 1, 0], [1274027, 2, 0, -1, 0], [658314, 2, 0, 0, 0], [213618, 0, 0, 2, 0],
    [-185116, 0, 1, 0, 0], [-114332, 0, 0, 0, 2], [58793, 2, 0, -2, 0], [57066, 2, -1, -1, 0],
    [53322, 2, 0, 1, 0], [45758, 2, -1, 0, 0], [-40923, 0, 1, -1, 0], [-34720, 1, 0, 0, 0],
    [-30383, 0, 1, 1, 0], [15327, 2, 0, 0, -2], [-12528, 0, 0, 1, 2], [10980, 0, 0, 1, -2],
    [10675, 4, 0, -1, 0], [10034, 0, 0, 3, 0], [8548, 4, 0, -2, 0], [-7888, 2, 1, -1, 0],
    [-6766, 2, 1, 0, 0], [-5163, 1, 0, -1, 0], [4987, 1, 1, 0, 0], [4036, 2, -1, 1, 0]];
  var bt = [
    [5128122, 0, 0, 0, 1], [280602, 0, 0, 1, 1], [277693, 0, 0, 1, -1], [173237, 2, 0, 0, -1],
    [55413, 2, 0, -1, 1], [46271, 2, 0, -1, -1], [32573, 2, 0, 0, 1], [17198, 0, 0, 2, 1],
    [9266, 2, 0, 1, -1], [8822, 0, 0, 2, -1], [8216, 2, -1, 0, -1], [4324, 2, 0, -2, -1],
    [4200, 2, 0, 1, 1], [-3359, 2, 1, 0, -1], [2463, 2, -1, -1, 1], [2211, 2, -1, 0, 1],
    [2065, 2, -1, -1, -1], [-1870, 0, 1, -1, -1], [1828, 4, 0, -1, -1], [-1794, 0, 1, 0, 1]];
  var sl = 0.0;
  for (var i = 0; i < lt.length; i++) {
    var term = lt[i];
    var arg = term[1] * d + term[2] * m + term[3] * mp + term[4] * f;
    sl += term[0] * moonE(e, term[2]) * Math.sin(arg * rad);
  }
  var sb = 0.0;
  for (var i2 = 0; i2 < bt.length; i2++) {
    var term2 = bt[i2];
    var arg2 = term2[1] * d + term2[2] * m + term2[3] * mp + term2[4] * f;
    sb += term2[0] * moonE(e, term2[2]) * Math.sin(arg2 * rad);
  }
  var lon = (lp + sl / 1000000.0) * rad;
  var lat = (sb / 1000000.0) * rad;
  var ce = Math.cos(ecl);
  var se = Math.sin(ecl);
  var slon = Math.sin(lon);
  var ra = Math.atan2(slon * ce - Math.tan(lat) * se, Math.cos(lon));
  var dec = Math.asin(Math.sin(lat) * ce + Math.cos(lat) * se * slon);
  return [ra, dec];
}

// Schlyter's day number is 0 at 1999-12-31 00:00 UT; J2000 is 1.5 days later. Astro.mc
// feeds daysSinceJ2000 straight in, so its sun runs 1.5 d * 0.9856 deg/day = 1.48 deg
// ahead in mean anomaly, i.e. ~6 min of RA. That is invisible in the only two places the
// .mc uses the sun (brightLimbTilt's bright-limb PA and the moon-dot elongation), but it
// puts sunrise/sunset ~6-7 min early, so the port corrects it here.
// See agent_docs/findings.md.
var SCHLYTER_EPOCH_OFFSET = 1.5;

// Geocentric equatorial sun coordinates [RA, Dec] in radians, Schlyter low precision.
// `dd` is days since J2000, as everywhere else in this module.
export function sunRaDec(dd, ecl) {
  var rad = Math.PI / 180.0;
  var d = dd + SCHLYTER_EPOCH_OFFSET;
  var ws = 282.9404 + 4.70935e-5 * d;
  var ms = 356.0470 + 0.9856002585 * d;
  var es = 0.016709 - 1.151e-9 * d;
  var msR = ms * rad;
  var eS = msR + es * Math.sin(msR) * (1.0 + es * Math.cos(msR));
  var xv = Math.cos(eS) - es;
  var yv = Math.sqrt(1.0 - es * es) * Math.sin(eS);
  var lonsun = Math.atan2(yv, xv) + ws * rad;
  var rs = Math.sqrt(xv * xv + yv * yv);
  var xs = rs * Math.cos(lonsun);
  var ys = rs * Math.sin(lonsun);
  var raSun = Math.atan2(ys * Math.cos(ecl), xs);
  var decSun = Math.atan2(ys * Math.sin(ecl),
    Math.sqrt(xs * xs + (ys * Math.cos(ecl)) * (ys * Math.cos(ecl))));
  return [raSun, decSun];
}

// Sky inclination of the moon (radians) = bright-limb position angle minus the parallactic
// angle, for an observer at latitude `latR` (rad) and longitude `lonDeg` (deg).
export function brightLimbTilt(dd, ecl, latR, lonDeg) {
  var rad = Math.PI / 180.0;
  var sr = sunRaDec(dd, ecl);
  var decSun = sr[1];
  var rd = moonRaDec(dd, ecl);
  var raMoon = rd[0];
  var decMoon = rd[1];
  // Bright-limb position angle (from celestial north).
  var dA = sr[0] - raMoon;
  var chi = Math.atan2(Math.cos(decSun) * Math.sin(dA),
    Math.sin(decSun) * Math.cos(decMoon) - Math.cos(decSun) * Math.sin(decMoon) * Math.cos(dA));
  // Parallactic angle (rotate to the local vertical).
  var ha = (gmstDeg(dd) + lonDeg) * rad - raMoon;
  var q = Math.atan2(Math.sin(ha),
    Math.tan(latR) * Math.cos(decMoon) - Math.sin(decMoon) * Math.cos(ha));
  return chi - q;
}

// Obliquity of the ecliptic (radians) at `ddv`.
function obliquity(ddv, rad) {
  return (23.4393 - 3.563e-7 * ddv) * rad;
}

// Moon equatorial position at `ddv` (days since J2000): [RA deg, Dec rad, GMST deg].
export function moonEqAt(ddv, rad) {
  var rd = moonRaDec(ddv, obliquity(ddv, rad));
  return [rd[0] / rad, rd[1], gmstDeg(ddv)];
}

// Sun equatorial position at `ddv`, same shape as moonEqAt.
export function sunEqAt(ddv, rad) {
  var rd = sunRaDec(ddv, obliquity(ddv, rad));
  return [rd[0] / rad, rd[1], gmstDeg(ddv)];
}

// Hour-angle rates (deg/hr): GMST advances 15.041 deg/hr, minus the body's own RA drift.
var RATE_MOON = 14.492; // 15.041 - 0.549
var RATE_SUN = 15.0;    // 15.041 - 0.041

// Standard altitudes (deg) of the body's centre at the horizon.
var H0_MOON = 0.125;    // refraction + ~parallax
var H0_SUN = -0.833;    // refraction 34' + semidiameter 16'

// Refine a horizon crossing from transit `tt` (days since J2000), direction sign
// (-1 rise, +1 set); null if it stops crossing under iteration.
export function horizonCross(eqAt, tt, sign, latR, h0, rate, rad) {
  var u = tt;
  for (var k = 0; k < 2; k++) {
    var pk = eqAt(u, rad);
    var c = (Math.sin(h0) - Math.sin(latR) * Math.sin(pk[1])) / (Math.cos(latR) * Math.cos(pk[1]));
    if (c > 1.0 || c < -1.0) {
      return null;
    }
    u = tt + sign * (Math.acos(c) / rad / rate) / 24.0; // days
  }
  return u;
}

// Newton on the hour angle, re-evaluating the moving position: days since J2000 of the
// meridian crossing nearest `seed`.
function transitDd(eqAt, seed, lonDeg, rate, rad) {
  var tt = seed;
  for (var k = 0; k < 2; k++) {
    var pk = eqAt(tt, rad);
    var ha = normDeg180((pk[2] + lonDeg) - pk[0]); // deg
    tt -= (ha / rate) / 24.0; // days
  }
  return tt;
}

// Days since J2000 -> local clock hour [0,24). tzoSec is the device-clock UTC offset.
export function localHourFromDd(ddv, tzoSec) {
  var f = ddv + 0.5;
  f -= Math.trunc(f); // fractional UTC day [0,1)
  if (f < 0.0) {
    f += 1.0;
  }
  var h = f * 24.0 + tzoSec / 3600.0;
  h -= 24.0 * Math.trunc(h / 24.0);
  if (h < 0.0) {
    h += 24.0;
  }
  return h;
}

// Days since J2000 of today's local noon, for a Unix time and clock offset. Seeding the
// sun solve here (rather than at `now`) pins it to today's events: Newton converges to the
// *nearest* transit, which flips to tomorrow's once the clock passes local midnight.
export function localNoonDd(nowSec, tzoSec) {
  var localMidnight = Math.floor((nowSec + tzoSec) / 86400) * 86400 - tzoSec;
  return daysSinceJ2000(localMidnight + 43200);
}

// Moonrise/moonset as local clock hours: [rise, set, state, transit]. Iterated (RA/Dec
// re-evaluated at the transit and each crossing). state: 0 normal, 1 up-all-day,
// 2 down-all-day.
export function moonRiseSet(ddNow, latR, lonDeg, tzoSec) {
  var rad = Math.PI / 180.0;
  var h0 = H0_MOON * rad;
  var p0 = moonEqAt(ddNow, rad);
  // Transit is computed before the rise/set guards so it is returned even when the moon is
  // circumpolar or never up (it depends on RA + longitude, not latitude).
  var tt = transitDd(moonEqAt, ddNow, lonDeg, RATE_MOON, rad);
  var transit = localHourFromDd(tt, tzoSec);
  var cosH0 = (Math.sin(h0) - Math.sin(latR) * Math.sin(p0[1])) / (Math.cos(latR) * Math.cos(p0[1]));
  if (cosH0 > 1.0) {
    return [0.0, 0.0, 2, transit]; // never rises
  }
  if (cosH0 < -1.0) {
    return [0.0, 0.0, 1, transit]; // circumpolar, never sets
  }
  var riseDd = horizonCross(moonEqAt, tt, -1, latR, h0, RATE_MOON, rad);
  var setDd = horizonCross(moonEqAt, tt, 1, latR, h0, RATE_MOON, rad);
  if (riseDd === null || setDd === null) {
    return [0.0, 0.0, 1, transit]; // grazing under iteration -> treat as up
  }
  return [localHourFromDd(riseDd, tzoSec), localHourFromDd(setDd, tzoSec), 0, transit];
}

// Sunrise/sunset as Unix seconds: [riseUnix, setUnix, state]. state: 0 normal, 1 up all day
// (midnight sun), 2 down all day (polar night).
//
// Returns absolute times rather than local hours so the view's call sites (drawDayNightArc,
// sunText) stay identical to the Monkey C, which consumes `Weather.getSunrise`'s Moment.
// `ddNoon` should be today's local noon (see localNoonDd).
export function sunRiseSet(ddNoon, latR, lonDeg) {
  var rad = Math.PI / 180.0;
  var h0 = H0_SUN * rad;
  var tt = transitDd(sunEqAt, ddNoon, lonDeg, RATE_SUN, rad);
  var p0 = sunEqAt(tt, rad);
  var cosH0 = (Math.sin(h0) - Math.sin(latR) * Math.sin(p0[1])) / (Math.cos(latR) * Math.cos(p0[1]));
  if (cosH0 > 1.0) {
    return [0.0, 0.0, 2]; // polar night
  }
  if (cosH0 < -1.0) {
    return [0.0, 0.0, 1]; // midnight sun
  }
  var riseDd = horizonCross(sunEqAt, tt, -1, latR, h0, RATE_SUN, rad);
  var setDd = horizonCross(sunEqAt, tt, 1, latR, h0, RATE_SUN, rad);
  if (riseDd === null || setDd === null) {
    return [0.0, 0.0, 1];
  }
  return [unixFromDd(riseDd), unixFromDd(setDd), 0];
}
