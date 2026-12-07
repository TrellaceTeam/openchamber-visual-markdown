import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanZoom, readLevels, screenKey, stepZoom, WheelSteps, withLevel, ZOOM_STEPS } from '../../src/shim/zoom';

test('stepZoom moves one step and stops at the ends', () => {
  assert.equal(stepZoom(100, 1), 110);
  assert.equal(stepZoom(100, -1), 90);
  assert.equal(stepZoom(200, 1), 200);
  assert.equal(stepZoom(50, -1), 50);
  // A level between steps goes to the next step in that direction.
  assert.equal(stepZoom(105, 1), 110);
  assert.equal(stepZoom(105, -1), 100);
  // Every step can be reached from 100 and back.
  let level = 50;
  const seen = [level];
  while (level < 200) seen.push((level = stepZoom(level, 1)));
  assert.deepEqual(seen, [...ZOOM_STEPS]);
});

test('cleanZoom takes only levels the editor accepts', () => {
  assert.equal(cleanZoom(125), 125);
  assert.equal(cleanZoom(66.6), 67);
  for (const bad of [49, 201, Number.NaN, Number.POSITIVE_INFINITY, '125', null, undefined, {}]) assert.equal(cleanZoom(bad), null, String(bad));
});

test('screenKey names a screen by its size', () => {
  assert.equal(screenKey({ width: 2560, height: 1440 }), '2560x1440');
  assert.equal(screenKey({ width: 1536.4, height: 864 }), '1536x864');
});

test('readLevels drops what is not a level', () => {
  assert.deepEqual([...readLevels({ '1920x1080': 125, '800x600': 'big', '1x1': 900 })], [['1920x1080', 125]]);
  for (const bad of [null, undefined, 3, 'x', [125]]) assert.equal(readLevels(bad).size, 0);
});

test('withLevel sets a screen, moves it to the end and keeps twenty screens', () => {
  assert.deepEqual(withLevel({ a: 110, b: 125 }, 'a', 150), { b: 125, a: 150 });
  assert.deepEqual(withLevel(undefined, 'a', 90), { a: 90 });
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`s${index}`, 100]));
  const kept = withLevel(many, 'new', 125);
  assert.equal(Object.keys(kept).length, 20);
  assert.equal(kept.s0, undefined);
  assert.equal(kept.new, 125);
});

test('WheelSteps: one mouse notch is one step, a pinch adds up, a pause starts over', () => {
  const wheel = new WheelSteps();
  // A notch away from the person zooms in, towards them zooms out.
  assert.equal(wheel.add({ deltaY: -100, deltaMode: 0, timeStamp: 0 }), 1);
  assert.equal(wheel.add({ deltaY: 100, deltaMode: 0, timeStamp: 50 }), -1);
  // A notch counted in lines.
  assert.equal(wheel.add({ deltaY: -3, deltaMode: 1, timeStamp: 100 }), 1);
  // Small pinch movements add up to one step.
  const pinch = [-10, -10, -10, -10].map((deltaY, index) => wheel.add({ deltaY, deltaMode: 0, timeStamp: 1000 + index * 16 }));
  assert.deepEqual(pinch, [0, 0, 0, 0]);
  assert.equal(wheel.add({ deltaY: -10, deltaMode: 0, timeStamp: 1064 }), 1);
  // What is left of one movement does not count after a pause.
  assert.equal(wheel.add({ deltaY: -40, deltaMode: 0, timeStamp: 2000 }), 0);
  assert.equal(wheel.add({ deltaY: -40, deltaMode: 0, timeStamp: 2500 }), 0);
  // Turning back starts over too.
  assert.equal(wheel.add({ deltaY: 40, deltaMode: 0, timeStamp: 2510 }), 0);
  assert.equal(wheel.add({ deltaY: 0, deltaMode: 0, timeStamp: 2520 }), 0);
});
