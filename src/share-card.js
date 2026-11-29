import { readFileSync } from 'node:fs';
import sharp from 'sharp';

const artwork = JSON.parse(readFileSync(new URL('./share-artwork.json', import.meta.url), 'utf8'));
const legacySanta = {
  sneezy: 'surprised', sleepy: 'chill', grumpy: 'mischievous',
  bashful: 'curious', doc: 'curious', dopey: 'winky',
};
const escape = (value) => String(value).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[character]);
const fontSize = (text, maximum, width) => Math.min(maximum, Math.floor(width / (Array.from(text).length * 0.9 || 1)));

export async function renderShareCard({ pack, photo, eyes, actor, partyName, leaderboard, total, origin, siteBrand, isFinal }) {
  const height = 670 + leaderboard.length * 88;
  if (height * 1200 > 20_000_000) throw Object.assign(new Error('Too many players to create a shareable image'), { status: 413 });
  const disguise = photo?.disguise ?? pack.defaultDisguise;
  const resolved = pack.id === 'santa' ? (legacySanta[disguise] ?? disguise) : disguise;
  const templates = artwork[pack.id]?.[pack.version];
  if (!templates || !Object.hasOwn(templates, resolved)) throw new Error('Unsupported share artwork');
  const template = photo ? templates[resolved].eyes : templates[resolved].blank;
  if (photo && !eyes) throw new Error('Eye image is missing');
  const eyeImage = photo ? await sharp(eyes).png().toBuffer() : null;
  const avatar = await sharp(Buffer.from(photo
    ? template.replace('__EYES__', `data:image/png;base64,${eyeImage.toString('base64')}`)
    : template)).resize(330, 386, { fit: 'fill' }).png().toBuffer();

  const mask = siteBrand === 'mask';
  const colors = mask
    ? { background: '#f8f6ff', ink: '#292443', panel: '#ede8f8', accent: '#6337a9', row: '#ffffff', mine: '#ede8f8' }
    : { background: '#faf7ed', ink: '#214e3c', panel: '#e9eddf', accent: '#b52d3a', row: '#fffdf6', mine: '#e6ecdc' };
  const score = leaderboard.find((row) => row.playerId === actor.id)?.score;
  if (score === undefined) throw new Error('Player is missing from the leaderboard');
  const rows = leaderboard.map((row, index) => {
    const y = 570 + index * 88;
    const rank = leaderboard.findIndex((other) => other.score === row.score) + 1;
    return `<rect x="56" y="${y}" width="1088" height="72" rx="14" fill="${row.playerId === actor.id ? colors.mine : colors.row}"/>
      <text x="78" y="${y + 46}" font-size="30" font-weight="700" fill="${colors.ink}">${rank}.</text>
      <text x="145" y="${y + 46}" font-size="${fontSize(row.name, 30, 700)}" font-weight="700" fill="${colors.ink}">${escape(row.name)}</text>
      <text x="1110" y="${y + 46}" text-anchor="end" font-size="34" font-weight="800" fill="${colors.accent}">${row.score} correct</text>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}">
    <rect width="1200" height="${height}" fill="${colors.background}"/>
    <g font-family="sans-serif">
      <text x="600" y="62" text-anchor="middle" font-size="34" font-weight="800" fill="${colors.ink}">${mask ? "WHO'S BEHIND THE MASK?" : "GUESS WHO'S SANTA?"}</text>
      <rect x="56" y="95" width="1088" height="420" rx="28" fill="${colors.panel}"/>
      <image x="84" y="112" width="330" height="386" href="data:image/png;base64,${avatar.toString('base64')}"/>
      <text x="470" y="195" font-size="${fontSize(`${actor.name}'s ${mask ? 'disguise' : 'Santa'}`, 48, 620)}" font-weight="700" fill="${colors.ink}">${escape(actor.name)}'s ${mask ? 'disguise' : 'Santa'}</text>
      <text x="470" y="252" font-size="${fontSize(partyName, 32, 620)}" fill="${colors.ink}">${escape(partyName)}</text>
      <text x="470" y="360" font-size="72" font-weight="800" fill="${colors.accent}">${score} of ${total} correct</text>
      <text x="64" y="555" font-size="38" font-weight="700" fill="${colors.ink}">${isFinal ? 'Leaderboard' : 'Leaderboard (scores so far)'}</text>
      ${rows}
      <text x="600" y="${height - 34}" text-anchor="middle" font-size="26" fill="${colors.ink}">${escape(new URL(origin).host)}</text>
    </g>
  </svg>`;
  return { image: await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer(), score, total };
}
