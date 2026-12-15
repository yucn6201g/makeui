// The 全画面 link opens a blob: URL, and a blob: document has the app's own
// origin. Generated HTML (any script a user or the model wrote) must therefore
// never be the blob's own content: it goes inside a sandboxed srcdoc frame with
// an opaque origin, like the inline preview. Preview.tsx builds the blob in an
// effect, so this tests the document builder and that the component uses it.
//
//   node test/fullscreen-doc.test.mjs      (from frontend/)
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execSync(
  `npx esbuild "${path.join(root, 'src/utils/preview/fullscreenDoc.ts')}" --bundle --platform=node --format=esm ` +
    `--outfile="${path.join(root, 'dist-test/fullscreen-doc.test.mjs')}"`,
  { stdio: 'pipe', cwd: root }
);
const { buildFullscreenDoc } = await import(
  pathToFileURL(path.join(root, 'dist-test/fullscreen-doc.test.mjs')).href
);

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log(`      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`);
  ok ? pass++ : fail++;
};

const evil = `<!DOCTYPE html><html><head><title>t</title></head><body><a href="#/x">go</a>` +
  `<script>fetch("/api?t="+localStorage.getItem('k')+"&a=1")</script></body></html>`;
const out = buildFullscreenDoc(evil);

const m = /<iframe ([^>]*)>/.exec(out);
check('there is exactly one iframe', (out.match(/<iframe/g) ?? []).length, 1);
check('it is sandboxed to scripts only', /\bsandbox="allow-scripts"/.test(m?.[1] ?? ''), true);
check('and never gets the app origin', out.includes('allow-same-origin'), false);

// Everything outside the srcdoc attribute value is what the blob's own origin runs.
const outside = out.replace(/srcdoc="[^"]*"/, 'srcdoc=""');
check('the wrapper itself holds no script', /<script/i.test(outside), false);
check('and no inline handler', /\son\w+\s*=/i.test(outside), false);
check('the generated script is not in the wrapper', outside.includes('localStorage'), false);

// A quote or ampersand in the document must not end the attribute early.
const srcdoc = /srcdoc="([^"]*)"/.exec(out)?.[1] ?? '';
check('the attribute value contains no raw quote or tag', /[<>"]/.test(srcdoc), false);
const decoded = srcdoc.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
check('it round-trips to the generated document', decoded.includes(evil.slice(evil.indexOf('<head>') + 6)), true);
check('and carries the nav guard so #/route links work', decoded.includes('makeui-nav-block'), true);

// A document that tries to close the frame and the attribute.
const breakout = buildFullscreenDoc('"></iframe><script>steal()</script>');
check('a breakout attempt stays inside the attribute',
  /<script/i.test(breakout.replace(/srcdoc="[^"]*"/, 'srcdoc=""')), false);

const src = readFileSync(path.join(root, 'src/components/workspace/Preview.tsx'), 'utf8');
check('Preview wraps the blob content', /new Blob\(\[buildFullscreenDoc\(doc\)\]/.test(src), true);
check('and never puts the raw document in a blob', /new Blob\(\[(?:doc|html|reactDoc)\b/.test(src), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
