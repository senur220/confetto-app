// Fan-facing Romanian words, from docs/DESIGN.md section 6. Keyed by the contract's error codes and reject reasons.
// Ending texts are split into a title and the next step, as in design/flow.html.

export const GENERIC = 'Ceva n-a mers. Mai încearcă o dată.';

// Inline messages for API error codes (shown under the form or on the screen that made the call).
const ERR: Record<string, string> = {
  CONSENT_REQUIRED: 'Bifează acordul ca să mergem mai departe.',
  NAME_TOO_SHORT: 'Scrie-ți numele întreg.',
  PHOTO_TOO_LARGE: 'Poza e prea mare. Alege una mai mică sau fă una nouă.',
  PHOTO_NOT_IMAGE: 'Fișierul ăsta nu e o poză.',
  CHECK_DOWN: 'Nu am putut să ne uităm la poze acum. Încearcă din nou într-un minut; pozele au rămas.',
  PAUSED: 'Am luat o pauză de la clipuri. Revino puțin mai târziu.',
  DAILY_CAP: 'Am luat o pauză de la clipuri. Revino puțin mai târziu.',
  CLIP_GONE: 'Clipul a fost șters.',
  // added 12 Dec 13:35 (name on the ticket, rate limit), words from the director
  NAME_MISMATCH: 'Numele nu se potrivește cu cel de pe bilet. Verifică biletul și scrie-l la fel.',
  RATE_LIMITED: 'Prea multe încercări. Mai încearcă peste câteva minute.',
};
export const errText = (code: string) => ERR[code] || GENERIC;

// Reject reasons from the face and body checks.
const REASON: Record<string, string> = {
  NO_FACE: 'Nu ți-am văzut fața. Ține telefonul drept în față.',
  FACE_COVERED: 'Ceva îți acoperă fața. Dă la o parte mâna, părul sau ochelarii de soare.',
  TOO_DARK: 'E prea întuneric. Întoarce-te cu fața spre lumină.',
  BLURRY: 'Poza a ieșit mișcată. Stai o clipă nemișcat.',
  SECOND_PERSON: 'Mai e cineva lângă tine în poză. Trebuie să fii doar tu.',
  NOT_FULL_BODY: 'Nu te vezi întreg. Fă un pas în spate, până intră și pantofii.',
  DIFFERENT_PERSON: 'Poza întreagă pare a altcuiva. Fă una cu tine.',
  NOT_A_PHOTO: 'Nu putem folosi poza asta. Mai fă una.',
  OTHER: 'Nu putem folosi poza asta. Mai fă una.',
};
export const reasonText = (r: string) => REASON[r] || REASON.OTHER;

// Closed states and ticket errors: chip, title, next step, button. Chip words and buttons come from design/flow.html.
export type End = { chip: [string, string, string]; title: string; next: string; btn?: string; obj: 'clip' | 'ticket'; code?: boolean };
export const ENDS: Record<string, End> = {
  blocked: { chip: ['bad', 'stop', 'Bilet oprit'], title: 'Nu am reușit cu pozele.', next: 'Treci pe la standul Confetto și te ajutăm.', obj: 'clip', code: true },
  failed: { chip: ['bad', 'warn', 'N-a ieșit'], title: 'Clipul nu a ieșit de data asta.', next: 'Biletul tău e încă bun: mai încearcă o dată.', btn: 'Mai încerc o dată', obj: 'clip' },
  expired: { chip: ['warn', 'clock', 'Timp expirat'], title: 'A trecut prea mult timp.', next: 'Deschide biletul din nou și o luăm de la capăt.', btn: 'Deschide biletul din nou', obj: 'clip' },
  'ticket-unknown': { chip: ['bad', 'ticket', 'Bilet negăsit'], title: 'Nu găsim biletul ăsta.', next: 'Mai scanează o dată codul de pe bilet.', btn: 'Scanez din nou', obj: 'ticket' },
  'ticket-busy': { chip: ['warn', 'ticket', 'Bilet ocupat'], title: 'Biletul e deschis acum pe alt telefon.', next: 'Continuă acolo sau încearcă din nou peste un sfert de oră.', btn: 'Încerc din nou', obj: 'ticket' },
  'ticket-used': { chip: ['warn', 'ticket', 'Bilet folosit'], title: 'Pe biletul ăsta s-a făcut deja un clip.', next: 'Clipul stă pe linkul primit atunci.', obj: 'ticket' },
  'ticket-blocked': { chip: ['bad', 'ticket', 'Bilet oprit'], title: 'Biletul e oprit momentan.', next: 'Treci pe la standul Confetto și îl pornim noi.', obj: 'ticket' },
  // the ticket was blocked by the fifth wrong name on the consent (words from the director, 12 Dec)
  'ticket-tries': { chip: ['bad', 'ticket', 'Bilet oprit'], title: 'Biletul e oprit momentan.', next: 'Biletul a fost blocat după prea multe încercări. Cere ajutor la standul Confetto.', obj: 'ticket' },
  error: { chip: ['warn', 'warn', 'Eroare'], title: 'Ceva n-a mers.', next: 'Mai încearcă o dată.', btn: 'Încerc din nou', obj: 'clip' },
};
// Ticket-open error codes to ending screens.
export const TICKET_END: Record<string, string> = {
  TICKET_UNKNOWN: 'ticket-unknown', TICKET_USED: 'ticket-used', TICKET_BLOCKED: 'ticket-blocked', TICKET_BUSY: 'ticket-busy',
  SESSION_EXPIRED: 'expired', NO_SESSION: 'expired',
};

export const TEMPLATE_NAMES = ['La Hackstage', 'Pe câmpul festivalului', 'Pe plajă, la apus'];

export const queueText = (n: number) => (n <= 0 ? 'E rândul tău.' : n === 1 ? 'Mai e unul înaintea ta.' : `Mai sunt ${n} înaintea ta.`);
