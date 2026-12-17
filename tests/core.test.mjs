import test from 'node:test';
import assert from 'node:assert/strict';
import { isoDurationToSeconds, score135, validateVideoUrl } from '../netlify/functions/core.mjs';

test('score normalization keeps the supported 1, 3, 5 values and preserves blanks', () => {
  assert.equal(score135(''), '');
  assert.equal(score135(null), '');
  assert.equal(score135(1), 1);
  assert.equal(score135(2), 1);
  assert.equal(score135(3), 3);
  assert.equal(score135(5), 5);
  assert.equal(score135('not a score'), '');
});

test('ISO video durations convert to seconds', () => {
  assert.equal(isoDurationToSeconds('PT1M2S'), 62);
  assert.equal(isoDurationToSeconds('PT2H'), 7200);
  assert.equal(isoDurationToSeconds('P1D'), null);
});

test('Instagram reel URLs are restricted to secure video CDN hosts', () => {
  assert.equal(
    validateVideoUrl('https://scontent.cdninstagram.com/reel.mp4'),
    'https://scontent.cdninstagram.com/reel.mp4'
  );
  assert.throws(() => validateVideoUrl('http://scontent.cdninstagram.com/reel.mp4'));
  assert.throws(() => validateVideoUrl('https://example.com/reel.mp4'));
  assert.throws(() => validateVideoUrl('https://127.0.0.1/reel.mp4'));
});
