// Self-check of the body guidance rules: node web/lib/bodyGuide.check.mts
import assert from 'node:assert/strict';
import { cutAt, judgeBody } from './bodyGuide.ts';
const ok = { people: 1, head: true, shoulders: [true, true] as [boolean, boolean], hips: true, knees: true, feet: true, h: 0.75, cx: 0.5, level: 0.05, facing: 0.24, light: 120, bg: 100 };
const j = (o: object) => judgeBody({ ...ok, ...o });
assert.deepEqual(j({}), { problem: null, block: false });
// these stop the photo, most important first
assert.deepEqual(j({ people: 0 }), { problem: 'none', block: true });
assert.deepEqual(j({ people: 2 }), { problem: 'many', block: true });
assert.deepEqual(j({ feet: false }), { problem: 'feet', block: true });
assert.deepEqual(j({ h: 0.95 }), { problem: 'feet', block: true }); // too close: the feet go next
assert.deepEqual(j({ head: false }), { problem: 'head', block: true });
assert.deepEqual(j({ h: 0.5 }), { problem: 'far', block: true });
assert.deepEqual(j({ light: 30, bg: 30 }), { problem: 'dark', block: true });
assert.deepEqual(j({ people: 2, feet: false }), { problem: 'many', block: true });
// advice: shown, the photo still goes ahead
assert.deepEqual(j({ cx: 0.8 }), { problem: 'centre', block: false });
assert.deepEqual(j({ facing: 0.08 }), { problem: 'facing', block: false }); // side-on
assert.deepEqual(j({ level: 0.4 }), { problem: 'facing', block: false });
assert.deepEqual(j({ light: 50, bg: 50 }), { problem: 'dark', block: false });
assert.deepEqual(j({ light: 80, bg: 230 }), { problem: 'backlight', block: false });
console.log('judgeBody: all cases pass');
// the generator's cut: mouth at 0.10, shoulders at 0.20 -> 0.145; skipped when unsure or out of 5..45 %
const pose = (mouth: number, sh: number, vis = 0.9) => Array.from({ length: 33 }, (_, k) => ({ x: 0.5, y: k === 9 || k === 10 ? mouth : k === 11 || k === 12 ? sh : 0.5, visibility: vis }));
assert.ok(Math.abs(cutAt(pose(0.1, 0.2))! - 0.145) < 1e-9);
assert.equal(cutAt(pose(0.1, 0.2, 0.3)), null);
assert.equal(cutAt(pose(0.01, 0.05)), null);
assert.equal(cutAt(pose(0.5, 0.6)), null);
assert.equal(cutAt(undefined), null);
console.log('cutAt: all cases pass');
