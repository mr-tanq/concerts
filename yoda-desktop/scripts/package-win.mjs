// Builds dist/Yoda-win32-x64 (a folder with Yoda.exe) and dist/Yoda-Windows.zip.
import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const withIcon = process.env.NO_ICON !== '1'; // setting the .exe icon needs Wine when building on Linux
const [appPath] = await packager({
  dir: '.', out: 'dist', overwrite: true, platform: 'win32', arch: 'x64', asar: true, prune: true,
  name: 'Yoda', executableName: 'Yoda', appCopyright: 'Yoda desktop pet',
  ...(withIcon ? { icon: 'assets/icon.ico', win32metadata: { FileDescription: 'Yoda desktop pet', ProductName: 'Yoda' } } : {}),
  ignore: [/^\/test($|\/)/, /^\/dist($|\/)/, /^\/scripts($|\/)/, /^\/\.gitignore$/],
});
// Keep only English and Greek Chromium language packs (the rest is ~40 MB).
const locales = `${appPath}/locales`;
for (const f of fs.readdirSync(locales)) if (!/^(en-US|en-GB|el)\.pak$/.test(f)) fs.rmSync(`${locales}/${f}`);
if (process.env.SKIP_ZIP === '1') { console.log('built', appPath); process.exit(0); }
const zip = 'dist/Yoda-Windows.zip';
fs.rmSync(zip, { force: true });
execFileSync('python3', ['-c', `import shutil; shutil.make_archive('dist/Yoda-Windows', 'zip', 'dist', '${appPath.split('/').pop()}')`]);
console.log('built', appPath, '→', zip, (fs.statSync(zip).size / 1e6).toFixed(1) + ' MB');
