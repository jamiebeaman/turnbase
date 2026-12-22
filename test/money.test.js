'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const money = require('../src/core/money');
const { ValidationError } = require('../src/core/errors');

test('parseDollarsToCents: plain and decorated input', () => {
  assert.equal(money.parseDollarsToCents('125'), 12500);
  assert.equal(money.parseDollarsToCents('125.5'), 12550);
  assert.equal(money.parseDollarsToCents('125.50'), 12550);
  assert.equal(money.parseDollarsToCents('$1,234.56'), 123456);
  assert.equal(money.parseDollarsToCents(19.99), 1999);
});

test('parseDollarsToCents: every result is an integer, never a float', () => {
  for (const input of ['0.1', '19.99', '100', '3.33', '$0.07']) {
    const cents = money.parseDollarsToCents(input);
    assert.ok(Number.isInteger(cents), `${input} -> ${cents} should be an integer`);
  }
});

test('parseDollarsToCents: rejects more than 2 decimal places', () => {
  assert.throws(() => money.parseDollarsToCents('1.999'), ValidationError);
});

test('parseDollarsToCents: rejects garbage rather than silently coercing it', () => {
  assert.throws(() => money.parseDollarsToCents('not a number'), ValidationError);
  assert.throws(() => money.parseDollarsToCents(NaN), ValidationError);
  assert.throws(() => money.parseDollarsToCents({}), ValidationError);
});

test('formatCents: grouping and two decimals, negative values print as -$', () => {
  assert.equal(money.formatCents(0), '$0.00');
  assert.equal(money.formatCents(12550), '$125.50');
  assert.equal(money.formatCents(123456), '$1,234.56');
  assert.equal(money.formatCents(-500), '-$5.00');
});

test('formatCents: rejects non-integer cents', () => {
  assert.throws(() => money.formatCents(1.5), ValidationError);
});

test('combineToMinutes: null when both fields are empty — time is optional', () => {
  assert.equal(money.combineToMinutes(undefined, undefined), null);
  assert.equal(money.combineToMinutes('', ''), null);
  assert.equal(money.combineToMinutes(null, null), null);
});

test('combineToMinutes: combines hours and minutes, accepts decimal hours', () => {
  assert.equal(money.combineToMinutes(1, 30), 90);
  assert.equal(money.combineToMinutes(1.5, 0), 90);
  assert.equal(money.combineToMinutes(0, 45), 45);
  assert.equal(money.combineToMinutes('2', '15'), 135);
});

test('combineToMinutes: rejects negative time and an explicit zero total', () => {
  assert.throws(() => money.combineToMinutes(-1, 0), ValidationError);
  assert.throws(() => money.combineToMinutes(0, 0), ValidationError);
});

test('parseTimeToMinutes: unlike combineToMinutes, empty and zero are both valid (0), never null', () => {
  assert.equal(money.parseTimeToMinutes(undefined, undefined), 0);
  assert.equal(money.parseTimeToMinutes('', ''), 0);
  assert.equal(money.parseTimeToMinutes(0, 0), 0);
});

test('parseTimeToMinutes: combines hours and minutes, accepts decimal hours', () => {
  assert.equal(money.parseTimeToMinutes(1, 30), 90);
  assert.equal(money.parseTimeToMinutes(1.5, 0), 90);
  assert.equal(money.parseTimeToMinutes('2', '15'), 135);
});

test('parseTimeToMinutes: rejects negative or non-numeric input', () => {
  assert.throws(() => money.parseTimeToMinutes(-1, 0), ValidationError);
  assert.throws(() => money.parseTimeToMinutes('soon', 0), ValidationError);
});

test('formatMinutes: hours/minutes combinations', () => {
  assert.equal(money.formatMinutes(0), '0m');
  assert.equal(money.formatMinutes(45), '45m');
  assert.equal(money.formatMinutes(60), '1h');
  assert.equal(money.formatMinutes(90), '1h 30m');
});

test('formatMinutes: rejects negative or non-integer minutes', () => {
  assert.throws(() => money.formatMinutes(-1), ValidationError);
  assert.throws(() => money.formatMinutes(1.5), ValidationError);
});
