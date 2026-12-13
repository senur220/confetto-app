// What media exists in web/public, read once at build time (server components only).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PUB = join(process.cwd(), 'public');
const list = (dir: string, re: RegExp) => {
  const full = join(PUB, dir);
  return existsSync(full) ? readdirSync(full).filter((f) => re.test(f)).sort().map((f) => `/${dir}/${f}`) : [];
};

export type Media = { wall: string[]; heroVideo?: string; heroPoster?: string };

export function media(): Media {
  const hero = list('media', /^hero\.(mp4|jpg|jpeg|webp)$/i);
  // The director may drop wall-NN.jpg into public/media/ too; prefer those, else the stills in public/wall/.
  const mediaWall = list('media', /^wall-\d+\.(jpg|jpeg|webp|png)$/i);
  return {
    wall: mediaWall.length >= 3 ? mediaWall : list('wall', /\.(jpg|jpeg|webp|png)$/i),
    heroVideo: hero.find((f) => /\.mp4$/i.test(f)),
    heroPoster: hero.find((f) => !/\.mp4$/i.test(f)),
  };
}
