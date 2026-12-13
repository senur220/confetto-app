import Anthropic from '@anthropic-ai/sdk';
import type { Env } from './util';

export const REASONS = ['NO_FACE', 'FACE_COVERED', 'TOO_DARK', 'BLURRY', 'SECOND_PERSON', 'NOT_FULL_BODY', 'DIFFERENT_PERSON', 'NOT_A_PHOTO', 'OTHER'] as const;
export type Reason = (typeof REASONS)[number];
/** `odd` is set when the model answered with a reason that does not belong to this check; the answer was treated as a pass (the raw reason is logged). */
export type Verdict = { ok: true; outfit?: string; odd?: string; genOk?: boolean } | { ok: false; reason: Reason };
export type CheckKind = 'face' | 'body';

/** Thrown when no verdict can be given (no key, HTTP error, timeout, refusal, unreadable answer). Nobody passes. */
export class CheckDown extends Error {}

export interface Verifier {
  /** face: [front, left, right, smile]; body: [body, front]. */
  check(kind: CheckKind, photos: Uint8Array[], gen?: Uint8Array): Promise<Verdict>;
}

// ---------------------------------------------------------------- simulated

/** Deterministic rules for tests: a photo whose bytes contain `@@REJECT:<REASON>@@` is rejected with that reason, `@@DOWN@@` makes the verifier unavailable. A headless copy containing `@@GEN_BAD@@` gets gen_ok false. */
export const simulatedVerifier: Verifier = {
  async check(kind, photos, gen) {
    const text = photos.map((p) => new TextDecoder('latin1').decode(p));
    if (text.some((t) => t.includes('@@DOWN@@'))) throw new CheckDown('simulated outage');
    for (const t of text) {
      const m = /@@REJECT:([A-Z_]+)@@/.exec(t);
      if (m) return { ok: false, reason: (REASONS as readonly string[]).includes(m[1]) ? (m[1] as Reason) : 'OTHER' };
    }
    const genOk = gen ? !new TextDecoder('latin1').decode(gen).includes('@@GEN_BAD@@') : undefined;
    return kind === 'body' ? { ok: true, outfit: 'a simulated outfit: dark jacket, light t-shirt, jeans', ...(gen ? { genOk } : {}) } : { ok: true };
  },
};

// ------------------------------------------------------------------- claude

const MODEL = 'claude-haiku-5-5';

/** Reasons a check may refuse with. NOT_FULL_BODY belongs to the body only; a face check never looks at the body. OTHER is not offered: "cannot tell" passes. */
export const ALLOWED: Record<CheckKind, readonly Reason[]> = {
  face: ['NO_FACE', 'FACE_COVERED', 'TOO_DARK', 'BLURRY', 'SECOND_PERSON', 'DIFFERENT_PERSON', 'NOT_A_PHOTO'],
  body: ['NOT_FULL_BODY', 'TOO_DARK', 'BLURRY', 'SECOND_PERSON', 'DIFFERENT_PERSON', 'NOT_A_PHOTO'],
};

const schemaFor = (kind: CheckKind, withGen = false) =>
  ({
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'reason', 'secondPersonClose', 'peopleCount', 'samePerson', 'wholeBody', 'wellLit', 'sharp', 'outfit', ...(withGen ? ['gen_ok'] : [])],
    properties: {
      ...(withGen ? { gen_ok: { type: 'boolean' } } : {}),
      verdict: { type: 'string', enum: ['ok', 'reject'] },
      reason: { type: 'string', enum: ['NONE', ...ALLOWED[kind]] },
      secondPersonClose: { type: 'boolean' },
      peopleCount: { type: 'integer' },
      samePerson: { type: 'string', enum: ['yes', 'no', 'cannot_tell'] },
      wholeBody: { type: 'boolean' },
      wellLit: { type: 'boolean' },
      sharp: { type: 'boolean' },
      outfit: { type: 'string' },
    },
  }) as const;

const SYSTEM = `You help check photos that a festival visitor took with a phone, to see whether a short personal video can be made from them. Be easygoing: refuse only when a photo is truly unusable for generating a likeness. You only judge the person in the foreground. You never identify anyone, never name anyone, and never comment on looks, age, body or clothes (the one exception is the plain outfit description asked for in the body check).
These are all fine and are never a reason to refuse: a head turned to the side, glasses, a hat or cap, a smile, hair over part of the face, mixed or uneven lighting, a busy or colourful background, a casual or imperfect pose.
Whenever you are unsure, do not refuse: choose "cannot_tell" for samePerson and verdict "ok". Set verdict to "reject" only when you are confident, and only with one of the reasons allowed for the check you were given. When verdict is ok, reason is NONE.
Fields: set secondPersonClose to true only when another person is right beside the visitor and about as prominent. Set peopleCount to the number of real people clearly visible. Set wellLit and sharp to false only when the photo is so dark or so blurred that the person can hardly be made out. Set wholeBody to false only when the head or the feet are cut off or hidden.`;

const TASK = {
  face:
    'These are FOUR CLOSE-UP photos of one face of one visitor, in this order: (1) frontal, neutral face; (2) head turned to one side; (3) head turned to the other side; (4) frontal, smiling. They are close-ups of the face only: the body is NOT expected, NOT visible and NOT part of this check. Never mention the body and never refuse because of it. ' +
    'Refuse only for these reasons: NO_FACE (a photo has no face at all), FACE_COVERED (a mask, hand or object hides most of the face, so the eyes, nose and mouth cannot be seen), SECOND_PERSON (another person is right beside the visitor and about as prominent), TOO_DARK or BLURRY (a photo is so dark or blurred that the face can hardly be made out), DIFFERENT_PERSON (the photos clearly show different people), NOT_A_PHOTO (a screen, drawing or print). ' +
    'Check that all four show the same person; turned heads, glasses, hats, smiles and hair over part of the face are normal. Set outfit to an empty string.',
  body:
    "Two photos: first a full-body photo (taken live or chosen from the visitor's gallery), then a frontal face photo of the visitor. Refuse unless all of these hold: (1) the person in the first photo is the same person as in the second (DIFFERENT_PERSON otherwise; say \"cannot_tell\" when unsure); (2) the whole body is visible from the top of the head to the feet (NOT_FULL_BODY otherwise); (3) exactly one person is in the photo, with no one else clearly visible next to or in front of the visitor; small, distant or blurred figures far in the background do not count (SECOND_PERSON otherwise); (4) the photo is bright and sharp enough to generate a video from (TOO_DARK or BLURRY otherwise). Different clothes, hairstyle, background or place than in the face photo are normal and are never a reason to refuse. Do not refuse for anything about the face photo itself: it is only for comparison. Allowed refusal reasons: NOT_FULL_BODY, TOO_DARK, BLURRY, SECOND_PERSON, DIFFERENT_PERSON, NOT_A_PHOTO. Set outfit to one plain sentence describing the outfit worn (colours and garments only), for a video prompt.",
};

/** Added to the body task when a third image (the headless copy) is sent. It never changes the verdict about the visitor. */
const GEN_TASK =
  ' A THIRD photo is also attached. Set gen_ok to true only when the third photo is the same photograph as the first one (same clothes, same background), cropped so that everything above the chin is gone, and no face is visible in it at all. Otherwise set gen_ok to false. Judge the visitor only from the first two photos: the third photo is never a reason to refuse, and it is not counted as another person.';

const b64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};

export interface ClaudeOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function claudeVerifier(apiKey: string | undefined, opts: ClaudeOptions = {}): Verifier {
  return {
    async check(kind, photos, gen) {
      if (!apiKey) throw new CheckDown('no API key');
      // No SDK retries: this code decides what is retried (one HTTP error yes, a timeout never).
      const client = new Anthropic({ apiKey, maxRetries: 0, timeout: opts.timeoutMs ?? 25_000, fetch: opts.fetch });
      const withGen = kind === 'body' && !!gen;
      const call = () =>
        client.messages.create({
          model: MODEL,
          max_tokens: 4096,
          system: SYSTEM,
          output_config: { effort: 'low', format: { type: 'json_schema', schema: schemaFor(kind, withGen) } },
          messages: [
            {
              role: 'user',
              content: [
                ...(withGen ? [...photos, gen] : photos).map((p) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: b64(p) } })),
                { type: 'text' as const, text: TASK[kind] + (withGen ? GEN_TASK : '') },
              ],
            },
          ],
        });

      let res: Anthropic.Message;
      try {
        res = await call();
      } catch (e) {
        if (e instanceof Anthropic.APIConnectionTimeoutError) throw new CheckDown('timeout');
        if (e instanceof Anthropic.APIError && typeof e.status === 'number') {
          try {
            res = await call();
          } catch {
            throw new CheckDown('HTTP error after one retry');
          }
        } else throw new CheckDown('request failed');
      }
      // Refusal and truncation are checked before the answer is read.
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') throw new CheckDown(`stop ${res.stop_reason}`);
      const block = res.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
      let a: { verdict?: string; reason?: string; secondPersonClose?: boolean; peopleCount?: number; samePerson?: string; wholeBody?: boolean; wellLit?: boolean; sharp?: boolean; outfit?: string; gen_ok?: boolean };
      try {
        a = JSON.parse(block?.text ?? '');
      } catch {
        throw new CheckDown('unreadable answer');
      }
      if (a.verdict !== 'ok' && a.verdict !== 'reject') throw new CheckDown('unreadable answer');
      // Code-level signals. Missing fields never refuse; an explicit false, "no" or a count above one does (the count only for the body).
      const signal = (): Reason | null => {
        if (a.secondPersonClose === true || (kind === 'body' && typeof a.peopleCount === 'number' && a.peopleCount > 1)) return 'SECOND_PERSON';
        if (a.samePerson === 'no') return 'DIFFERENT_PERSON';
        if (kind === 'body' && a.wholeBody === false) return 'NOT_FULL_BODY';
        if (a.wellLit === false) return 'TOO_DARK';
        if (a.sharp === false) return 'BLURRY';
        return null;
      };
      let odd: string | undefined;
      if (a.verdict === 'reject') {
        const raw = String(a.reason ?? '');
        if ((ALLOWED[kind] as readonly string[]).includes(raw)) return { ok: false, reason: raw as Reason };
        // A reason that does not belong to this check (a body reason on a face check, NONE, OTHER, anything unknown): not a refusal on its own.
        odd = raw.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'EMPTY';
      }
      const s = signal();
      if (s) return { ok: false, reason: s };
      if (kind === 'body') return { ok: true, outfit: (a.outfit ?? '').replace(/\s+/g, ' ').trim().slice(0, 240) || 'casual everyday outfit', ...(odd ? { odd } : {}), ...(withGen ? { genOk: a.gen_ok === true } : {}) };
      return odd ? { ok: true, odd } : { ok: true };
    },
  };
}

export function verifierFor(env: Env): Verifier {
  return env.VERIFIER_MODE === 'simulated' ? simulatedVerifier : claudeVerifier(env.ANTHROPIC_API_KEY);
}
export const verifierMode = (env: Env) => (env.VERIFIER_MODE === 'simulated' ? 'simulated' : 'claude');
