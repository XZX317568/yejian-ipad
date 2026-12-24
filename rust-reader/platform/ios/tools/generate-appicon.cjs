// Regenerate the checked-in catalog from the SVG masters used by the picker.
// Node + sharp are only used when the artwork changes, never by Xcode or the app.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const sharp = require('sharp');
sharp.concurrency(1);

const icons = path.resolve(__dirname, '../../../web-ui/icons');
const primary = path.resolve(__dirname, '../Yejian/Assets.xcassets/AppIcon.appiconset');
const output = path.resolve(process.argv[2] || primary);
const layout = fs.readFileSync(path.join(primary, 'Contents.json'), 'utf8');
const slots = JSON.parse(layout).images;

async function generate() {
  const { covers } = await import(pathToFileURL(path.join(icons, 'catalog.mjs')).href);
  const [defaultCover, ...alternates] = Object.keys(covers);
  const project = fs.readFileSync(path.resolve(__dirname, '../Yejian.xcodeproj/project.pbxproj'), 'utf8');
  const entries = [...project.matchAll(/ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES\s*=\s*([^;]+);/g)];
  if (defaultCover !== 'Cosmos' || entries.length !== 2 || entries.some(([, list]) =>
    list.match(/[a-zA-Z0-9]+/g)?.join(' ') !== alternates.join(' '))) {
    throw new Error('Check primary icon and alternate names in Debug and Release against icons/catalog.mjs');
  }
  for (const key of Object.keys(covers)) {
    const dir = key === defaultCover ? output : path.join(path.dirname(output), `${key}.appiconset`);
    fs.mkdirSync(dir, { recursive: true });
    const source = fs.readFileSync(path.join(icons, `${key}.svg`));
    const sizes = new Map();
    for (const { filename, size, scale } of slots) {
      const px = parseFloat(size) * parseFloat(scale);
      if (!sizes.has(px)) {
        const png = await sharp(source).resize(px).removeAlpha().png().toBuffer();
        sizes.set(px, png);
      }
      fs.writeFileSync(path.join(dir, filename), sizes.get(px));
    }
    if (dir !== primary) fs.writeFileSync(path.join(dir, 'Contents.json'), layout);
    console.log(`${path.basename(dir)}: ${covers[key]} × ${slots.length}`);
  }
  const info = path.join(path.dirname(output), 'Contents.json');
  if (!fs.existsSync(info)) fs.copyFileSync(path.join(primary, '../Contents.json'), info);
}
generate().catch(error => { console.error(error); process.exitCode = 1; });
