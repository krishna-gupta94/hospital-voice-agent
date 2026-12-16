import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatRelativeDates,
  isFullName,
  isValidPhone,
  mergeCollectedDetails,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor';
import { INITIAL_COLLECTED_DETAILS } from '../../shared/types';

test('normalizes Indian phone numbers and rejects incomplete numbers', () => {
  assert.equal(normalizePhoneDigits('+91 98765-43210'), '9876543210');
  assert.equal(normalizePhoneDigits('09876543210'), '9876543210');
  assert.equal(isValidPhone('9876543210'), true);
  assert.equal(isValidPhone('+91 98765 43210'), true);
  assert.equal(isValidPhone('987654'), false);
  assert.equal(isValidPhone(''), false);
});

test('validates single-word and multi-word patient names while rejecting noise', () => {
  assert.equal(isFullName('Krishna'), true);
  assert.equal(isFullName('Rohan'), true);
  assert.equal(isFullName('Rohan Verma'), true);
  assert.equal(isFullName('Dr. Meera Kulkarni'), true);
  assert.equal(isFullName(''), false);
  assert.equal(isFullName('9876543210'), false);
});

test('parses valid patient ages and rejects out-of-range inputs', () => {
  assert.equal(parseAge('32 years'), 32);
  assert.equal(parseAge(8), 8);
  assert.equal(parseAge(0), null);
  assert.equal(parseAge(150), null);
  assert.equal(parseAge('unknown'), null);
});

test('formats relative date context accurately for aaj, kal, and parso', () => {
  const fixedNow = new Date(2026, 11, 5, 10, 0, 0); // Dec 5, 2026
  const ctx = formatRelativeDates(fixedNow);
  assert.equal(ctx.todayIso, '2026-12-05');
  assert.equal(ctx.tomorrowIso, '2026-12-06');
  assert.equal(ctx.dayAfterIso, '2026-12-07');
});

test('merges live collected details without erasing previously captured fields', () => {
  const step1 = mergeCollectedDetails(INITIAL_COLLECTED_DETAILS, {
    intent: 'booking',
    name: 'Ananya Gupta',
  });
  const step2 = mergeCollectedDetails(step1, {
    age: '29',
    phone: '9876543210',
    confirmed: true,
  });
  assert.equal(step2.intent, 'booking');
  assert.equal(step2.name, 'Ananya Gupta');
  assert.equal(step2.age, '29');
  assert.equal(step2.phone, '98765 43210');
  assert.equal(step2.confirmed, true);
});
