'use strict';

const { ValidationError } = require('./errors');

// Money is always integer cents. Time is always integer minutes. Nothing in
// this file — or anywhere that touches a stored value — represents either
// as a float. Floats are only ever a *display* concern, produced here and
// consumed nowhere else.

/**
 * Parses a dollar amount (string like "125", "1,234.50", "$40" or a plain
 * number) into integer cents. Throws on anything with more than 2 decimal
 * places, or that isn't a number at all — silently rounding a mistyped
 * amount is worse than refusing it.
 */
function parseDollarsToCents(input) {
  let numeric;

  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new ValidationError(`"${input}" is not a valid dollar amount`);
    }
    numeric = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim().replace(/^\$/, '').replace(/,/g, '');
    if (!/^-?\d+(\.\d{1,2})?$/.test(trimmed)) {
      throw new ValidationError(`"${input}" is not a valid dollar amount (use up to 2 decimal places)`);
    }
    numeric = Number(trimmed);
  } else {
    throw new ValidationError(`expected a string or number, got ${typeof input}`);
  }

  // Round rather than truncate, to absorb float artifacts like
  // 19.99 * 100 === 1998.9999999999998.
  return Math.round(numeric * 100);
}

/** Formats integer cents as "$1,234.56". Negative values print as "-$…". */
function formatCents(cents) {
  if (!Number.isInteger(cents)) {
    throw new ValidationError(`formatCents expects an integer number of cents, got ${cents}`);
  }
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const remainder = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}$${dollars}.${remainder}`;
}

/**
 * Combines separate hours/minutes fields (as taken from a form — see
 * tasks.completeTask) into a single integer minute count. Accepts decimal
 * hours ("1.5" -> 90m). Returns null if both fields are empty, so callers
 * can tell "no time entered" apart from "zero time entered".
 */
function combineToMinutes(hours, minutes) {
  const hoursEmpty = hours === undefined || hours === null || hours === '';
  const minutesEmpty = minutes === undefined || minutes === null || minutes === '';
  if (hoursEmpty && minutesEmpty) {
    return null;
  }

  const h = hoursEmpty ? 0 : Number(hours);
  const m = minutesEmpty ? 0 : Number(minutes);
  if (!Number.isFinite(h) || !Number.isFinite(m)) {
    throw new ValidationError('hours and minutes must be numbers');
  }
  if (h < 0 || m < 0) {
    throw new ValidationError('hours and minutes cannot be negative');
  }

  const total = Math.round(h * 60) + Math.round(m);
  if (total <= 0) {
    throw new ValidationError('total time must be greater than zero');
  }
  return total;
}

/**
 * Like combineToMinutes, but for "set this task's time to exactly this"
 * rather than "log an additional entry" (see tasks.setUnbilledTime): empty
 * always means 0 minutes, never null, and 0 is a valid result rather than
 * an error — clearing a task's unbilled time to nothing is a real,
 * meaningful target, not a mistake to reject.
 */
function parseTimeToMinutes(hours, minutes) {
  const hoursEmpty = hours === undefined || hours === null || hours === '';
  const minutesEmpty = minutes === undefined || minutes === null || minutes === '';

  const h = hoursEmpty ? 0 : Number(hours);
  const m = minutesEmpty ? 0 : Number(minutes);
  if (!Number.isFinite(h) || !Number.isFinite(m)) {
    throw new ValidationError('hours and minutes must be numbers');
  }
  if (h < 0 || m < 0) {
    throw new ValidationError('hours and minutes cannot be negative');
  }

  return Math.round(h * 60) + Math.round(m);
}

/** Formats integer minutes as "1h 30m", "45m", "2h" or "0m". */
function formatMinutes(minutes) {
  if (!Number.isInteger(minutes) || minutes < 0) {
    throw new ValidationError(`formatMinutes expects a non-negative integer, got ${minutes}`);
  }
  if (minutes === 0) return '0m';

  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

module.exports = {
  parseDollarsToCents,
  formatCents,
  combineToMinutes,
  parseTimeToMinutes,
  formatMinutes,
};
