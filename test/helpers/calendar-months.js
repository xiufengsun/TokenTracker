"use strict";

// Calendar months in UTC with day-of-month clamping, matching PostgreSQL's
// `timestamptz + interval 'N months'`. Using Date#setUTCMonth on the 29th-31st
// overflows into the following month (Jan 31 + 1 month = Mar 2 during a
// non-leap year), which breaks billing-period fixtures near month-end.
function addUtcMonths(value, months) {
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth() + months,
    1,
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds(),
  ));
  const daysInTarget = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, daysInTarget));
  return target;
}

module.exports = { addUtcMonths };
