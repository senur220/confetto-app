// Self-check of the face guidance rules: node web/lib/faceGuide.check.mts
import assert from 'node:assert/strict';
import { closeness, eyesOpen, judge } from './faceGuide.ts';
const base = { faces: 1, h: 0.5, cx: 0.5, cy: 0.5, yaw: 0, pitch: 0, smile: 0, blink: 0.1, face: 130, bg: 110, halves: [125, 135] as [number, number] };
const j = (o: object, p: any, n?: number) => judge({ ...base, ...o }, p, n);
const ok = { problem: null, block: false, pose: true };
assert.deepEqual(j({}, 'front'), ok);
// only these stop the photo
assert.deepEqual(j({ faces: 0 }, 'front'), { problem: 'none', block: true, pose: false });
assert.deepEqual(j({ faces: 2 }, 'front'), { problem: 'many', block: true, pose: false });
assert.deepEqual(j({ face: 30, bg: 30 }, 'front'), { problem: 'dark', block: true, pose: false });
// advice: the line shows, the photo still goes ahead
assert.deepEqual(j({ face: 50, bg: 60 }, 'front'), { problem: 'dark', block: false, pose: true });
assert.deepEqual(j({ face: 120, bg: 230 }, 'front'), { problem: 'backlight', block: false, pose: true });
assert.deepEqual(j({ halves: [70, 140] }, 'front'), { problem: 'shadow', block: false, pose: true });
assert.deepEqual(j({ h: 0.3 }, 'front'), { problem: 'far', block: false, pose: true });
assert.deepEqual(j({ h: 0.75 }, 'front'), { problem: 'close', block: false, pose: true });
assert.deepEqual(j({ cx: 0.7 }, 'front'), { problem: 'center', block: false, pose: true });
// out of the wide ranges: no photo yet
assert.equal(j({ h: 0.2 }, 'front').pose, false);
assert.equal(j({ h: 0.9 }, 'front').pose, false);
assert.equal(j({ cx: 0.95, cy: 0.9 }, 'front').pose, false); // centre outside the circle
assert.equal(j({ yaw: 17 }, 'front').pose, true);
assert.equal(j({ yaw: 20 }, 'front').pose, false);
assert.equal(j({ pitch: -19 }, 'front').pose, true);
assert.equal(j({ pitch: 25 }, 'front').pose, false);
assert.equal(j({ yaw: 15 }, 'left').pose, true); // taken as soon as it passes 14
assert.equal(j({ yaw: 12 }, 'left').pose, false);
assert.equal(j({ yaw: -30 }, 'left').pose, false); // the wrong side
assert.equal(j({ yaw: -30 }, 'right').pose, true);
assert.equal(j({ yaw: 59 }, 'left').pose, true);
assert.equal(j({ yaw: 65 }, 'left').pose, false);
assert.equal(j({ smile: 0.31 }, 'smile').pose, true);
assert.equal(j({ smile: 0.2 }, 'smile').pose, false);
assert.equal(j({ smile: 0.2 }, 'smile', 0.04).pose, true); // 0.15 above the guest's own neutral face
assert.equal(j({ smile: 0.5, yaw: 25 }, 'smile').pose, false); // the smile is a front photo
const k = (o: object, p: any, n?: number) => closeness({ ...base, ...o }, p, n);
assert.equal(k({}, 'front'), 1);
assert.equal(k({ faces: 0 }, 'front'), 0);
assert.equal(k({ yaw: 7 }, 'left'), 0.5); // halfway to the 14 degree turn
assert.ok(k({ yaw: 1 }, 'left') > 0.05); // it moves with the first degree
assert.equal(k({ yaw: 10 }, 'right'), 0); // the wrong way
assert.equal(k({ yaw: -30 }, 'right'), 1);
assert.equal(k({ smile: 0.15 }, 'smile'), 0.5);
assert.ok(k({ h: 0.15 }, 'front') < 1 && k({ h: 0.15 }, 'front') > 0.7);
const e = (blink: number, p: any) => eyesOpen({ ...base, blink }, p);
assert.equal(e(0.3, 'front'), true);
assert.equal(e(0.55, 'front'), false); // frontal photos: under 0.5
assert.equal(e(0.55, 'smile'), false);
assert.equal(e(0.55, 'left'), true); // turns: under 0.6
assert.equal(e(0.65, 'right'), false);
assert.equal(j({ blink: 0.9 }, 'front').problem, null); // closed eyes are never a message
console.log('judge, closeness and eyes: all cases pass');
