import { packager } from '@electron/packager';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function runPack() {
  const appPaths = await packager({
    dir: rootDir,
    name: 'Agent Nexus',
    platform: 'win32',
    arch: 'x64',
    out: path.join(rootDir, 'release'),
    overwrite: true,
    icon: path.join(rootDir, 'resources', 'icon.ico'),
    asar: {
      unpack: '**/resources/**',
    },
    ignore: [
      /^\/tests($|\/)/,
      /^\/src($|\/)/,
      /^\/\.superpowers($|\/)/,
      /^\/\.git($|\/)/,
      /^\/release($|\/)/,
      /^\/tsconfig.*\.json$/,
      /^\/vitest\.config\.ts$/,
      /^\/vite\.config\.ts$/,
    ],
    win32metadata: {
      CompanyName: 'Agent Nexus',
      FileDescription: 'Agent Nexus AI Mission Control',
      ProductName: 'Agent Nexus',
    },
  });

  console.log('Packaged successfully:', appPaths.join(', '));
}

runPack().catch((err) => {
  console.error('Packaging failed:', err);
  process.exit(1);
});
