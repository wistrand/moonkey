// Port of source/CalendarMath.mc (`module Cal`). Pure Gregorian-calendar + DST math,
// no timezone database.
//
// PORT NOTE: Monkey C truncates on integer operands; JS does not. Every `/` that was an
// integer division in the .mc is wrapped in Math.trunc here. The .mc notes that `/` is
// floor for the positive values these functions see, so trunc matches. Missing one of
// these produces a confidently wrong date rather than an obvious break.

// Hours to add for DST given the zone's rule group and the zone's local fractional
// day-of-year (`nowFrac`). Transitions are taken at ~02:00 local (the `h` threshold) so the
// changeover doesn't jump at midnight.
// group: 1 EU (last Sun Mar -> last Sun Oct), 2 US (2nd Sun Mar -> 1st Sun Nov),
// 3 AU/Sydney (1st Sun Oct -> 1st Sun Apr), 4 NZ (last Sun Sep -> 1st Sun Apr).
// 3 and 4 are southern-hemisphere and wrap the year.
export function dstHours(group, year, nowFrac) {
  var h = 2.0 / 24.0; // transition near 02:00 local standard time
  if (group === 1) {
    var s1 = doy(year, 3, lastSunday(year, 3)) + h;
    var e1 = doy(year, 10, lastSunday(year, 10)) + h;
    return (nowFrac >= s1 && nowFrac < e1) ? 1.0 : 0.0;
  }
  if (group === 2) {
    var s2 = doy(year, 3, nthSunday(year, 3, 2)) + h;
    var e2 = doy(year, 11, nthSunday(year, 11, 1)) + h;
    return (nowFrac >= s2 && nowFrac < e2) ? 1.0 : 0.0;
  }
  if (group === 3) {
    var s3 = doy(year, 10, nthSunday(year, 10, 1)) + h;
    var e3 = doy(year, 4, nthSunday(year, 4, 1)) + h;
    return (nowFrac >= s3 || nowFrac < e3) ? 1.0 : 0.0;
  }
  if (group === 4) { // NZ: last Sun Sep -> 1st Sun Apr (southern, wraps)
    var s4 = doy(year, 9, lastSunday(year, 9)) + h;
    var e4 = doy(year, 4, nthSunday(year, 4, 1)) + h;
    return (nowFrac >= s4 || nowFrac < e4) ? 1.0 : 0.0;
  }
  return 0.0;
}

// Day of week (0 = Sunday) for a Gregorian date, via Sakamoto.
export function weekday(y, m, d) {
  var t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  var yy = (m < 3) ? y - 1 : y;
  return (yy + Math.trunc(yy / 4) - Math.trunc(yy / 100) + Math.trunc(yy / 400)
    + t[m - 1] + d) % 7;
}

// Day-of-month of the nth (1-based) Sunday of a month.
export function nthSunday(y, m, n) {
  var first = 1 + ((7 - weekday(y, m, 1)) % 7);
  return first + 7 * (n - 1);
}

// Day-of-month of the last Sunday of a month.
export function lastSunday(y, m) {
  var ld = daysInMonth(y, m);
  return ld - weekday(y, m, ld);
}

export function leapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
}

export function daysInMonth(y, m) {
  if (m === 2) {
    return leapYear(y) ? 29 : 28;
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

// Day of year (1..366).
export function doy(y, m, d) {
  var dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  var n = d;
  for (var k = 1; k < m; k++) {
    n += dim[k - 1];
  }
  if (m > 2 && leapYear(y)) {
    n += 1;
  }
  return n;
}

// Gregorian (y, m, d) -> Solar Hijri / Jalali (Persian) [jy, jm, jd]. The arithmetic
// 33-year-cycle algorithm; matches the astronomical Persian calendar for modern dates.
export function toJalali(gy, gm, gd) {
  var gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  var y = gy;
  var jy = 0;
  if (y <= 1600) {
    jy = 0; y -= 621;
  } else {
    jy = 979; y -= 1600;
  }
  var gy2 = (gm > 2) ? (y + 1) : y;
  var days = 365 * y + Math.trunc((gy2 + 3) / 4) - Math.trunc((gy2 + 99) / 100)
    + Math.trunc((gy2 + 399) / 400) - 80 + gd + gdm[gm - 1];
  jy += 33 * Math.trunc(days / 12053);
  days %= 12053;
  jy += 4 * Math.trunc(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.trunc((days - 1) / 365);
    days = (days - 1) % 365;
  }
  var jm = 0;
  var jd = 0;
  if (days < 186) {
    jm = 1 + Math.trunc(days / 31);
    jd = 1 + (days % 31);
  } else {
    jm = 7 + Math.trunc((days - 186) / 30);
    jd = 1 + ((days - 186) % 30);
  }
  return [jy, jm, jd];
}
