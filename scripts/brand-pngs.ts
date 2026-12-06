// Renders the network marks from packages/contracts/networks.ts as PNGs for emails, where
// most clients (Gmail, Outlook) do not display SVG. Run after changing a mark:
//   node --experimental-transform-types scripts/brand-pngs.ts
import { mkdirSync } from 'node:fs';
import sharp from 'sharp';
import { networkBrands } from '../packages/contracts/networks.ts';

const size = 96;
const directory = new URL('../apps/web/public/brands/', import.meta.url);
mkdirSync(directory, { recursive: true });

for (const [provider, brand] of Object.entries(networkBrands)) {
  const fill = brand.mode === 'fill';
  const scale = fill ? 1 : brand.scale;
  const offset = (24 - 24 * scale) / 2;
  const instagram = provider === 'instagram';
  const background = instagram ? 'url(#g)' : brand.background;
  const mark = (color: string, shift = '') => `<path d="${brand.path}" fill="${color}" transform="translate(${offset} ${offset}) scale(${scale})${shift}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24">
${instagram ? '<defs><radialGradient id="g" cx="30%" cy="107%" r="150%"><stop offset="0" stop-color="#fdf497"/><stop offset=".05" stop-color="#fdf497"/><stop offset=".45" stop-color="#fd5949"/><stop offset=".6" stop-color="#d6249f"/><stop offset=".9" stop-color="#285aeb"/></radialGradient></defs>' : ''}
<circle cx="12" cy="12" r="12" fill="${background}"/>
${provider === 'tiktok' ? mark('#25f4ee', ' translate(-.9 -.6)') + mark('#fe2c55', ' translate(.9 .6)') : ''}
${mark(fill ? brand.color : '#fff')}</svg>`;
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(new URL(`${provider}.png`, directory).pathname);
}
console.log(`Wrote ${Object.keys(networkBrands).length} marks to apps/web/public/brands`);
