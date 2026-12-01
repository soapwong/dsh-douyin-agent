import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const entryFile = path.join(rootDir, 'src', 'client', 'index.tsx');
const outFile = path.join(rootDir, 'dist', 'client.js');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

fs.mkdirSync(path.dirname(outFile), { recursive: true });

const result = await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  external: [
    'react',
    'react-dom',
    '@deepseek-ai/*',
  ],
  minify: false,
  sourcemap: false,
});

const bundledCode = result.outputFiles[0]?.text ?? '';

const wrapped = [
  `window.__ModuleLoader__.load({`,
  `  id: ${JSON.stringify(pkg.name)},`,
  `  factory: (require) => {`,
  `    var module = { exports: {} };`,
  `    var exports = module.exports;`,
  bundledCode,
  `    return module.exports;`,
  `  },`,
  `});`,
  '',
].join('\n');

fs.writeFileSync(outFile, wrapped, 'utf8');
console.log(`[build-client] Wrote ${path.relative(rootDir, outFile)} (${Buffer.byteLength(wrapped, 'utf8')} bytes)`);
