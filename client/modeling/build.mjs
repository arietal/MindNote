import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const source = dirname(fileURLToPath(import.meta.url));
const dependencies = resolve(process.env.MINDNOTE_MODELING_MODULES || join(source, 'node_modules'));
const require = createRequire(join(dependencies, 'package.json'));
const { build } = require('esbuild');
const licenses = await Promise.all([join(dependencies, 'three/LICENSE'), join(dependencies, 'manifold-3d/LICENSE'),
  join(source, 'text-glyphs.LICENSE')].map(file => readFile(file, 'utf8')));
const { outputFiles: [bundle] } = await build({
  entryPoints: [join(source, 'workspace.js')],
  nodePaths: [dependencies],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  external: ['node:*'],
  legalComments: 'inline',
  banner: { js: '/*!\n' + licenses.join('\n') + '\n*/' },
  minify: true,
  write: false
});
const wasm = await readFile(join(dependencies, 'manifold-3d/manifold.wasm'));
const client = join(source, '../mindmap.html');
let html = await readFile(client, 'utf8');
for (const [id, bytes] of [['canvasModelingBundle', bundle.contents], ['canvasModelingWasm', wasm]]) {
  const marker = new RegExp('(<script type="application/octet-stream" id="' + id + '">)[\\s\\S]*?(</script>)');
  if (!marker.test(html)) throw new Error('Missing standalone HTML bundle marker ' + id);
  const payload = gzipSync(bytes, { level: 9 }).toString('base64').match(/.{1,120}/g).join('\n');
  html = html.replace(marker, (_, open, close) => open + '\n' + payload + '\n' + close);
}
await Promise.all([
  writeFile(client, html),
  writeFile(join(source, '../../platforms/android/app-project/app/src/main/assets/mindmap.html'), html)
]);
