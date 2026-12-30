"use strict";

// Date#setUTCMonth overflows short months (Jan 30 + 1 = Mar 2), which billing
// rejects as an invalid term. Clamp to the last day like the billing code does.
function addUtcMonths(value, months) {
  const date = new Date(value);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date;
}

module.exports = { addUtcMonths };
