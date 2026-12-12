// A job reads, and then deletes, only the objects its own API call wrote for it.
//
// Large fields reach a job as an S3 key, `temp/<jobId>.<part>`. The routes name
// the fields they send (job-payload-fields.test.mjs), so a client has no way to put
// a key of its own there; this is the same rule where the object is read, for the
// next caller that gets it wrong.
//
//   node test/job-relay-keys.test.mjs      (from backend/)
import * as esbuild from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist/job-relay-keys.test.mjs');

// The pipeline is replaced: what a job hands it is the question, not what it builds.
const STUB = `const run = (o) => globalThis.__pipeline(o);
export { run as generateUI, run as planUI, run as modifyUI };`;
await esbuild.build({
  entryPoints: [path.join(root, 'src/handlers/job-runner.ts')],
  bundle: true, platform: 'node', format: 'esm', outfile: out,
  // External, so the bundle and this file share the clients patched below.
  external: ['@aws-sdk/*'],
  loader: { '.txt': 'text' }, logLevel: 'error',
  banner: { js: "import{createRequire}from'module';const require=createRequire(import.meta.url);" },
  plugins: [{
    name: 'stub-pipeline',
    setup(b) {
      b.onResolve({ filter: /orchestration\/(generate\/(graph|plan)|edit\/meta-orchestrator)\.js$/ }, () => ({ path: 'pipeline', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: STUB }));
    },
  }],
});

const s3 = [];
S3Client.prototype.send = async (cmd) => {
  const op = cmd.constructor.name.replace('Command', '');
  if (op !== 'PutObject') s3.push(`${op} ${cmd.input.Key}`);
  return { Body: { transformToString: async () => 'CONTENTS' } };
};
let status;
DynamoDBClient.prototype.send = async (cmd) => {
  status = cmd.input?.ExpressionAttributeValues?.[':status']?.S ?? status;
  return {};
};
const { runJob } = await import(pathToFileURL(out).href);

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log(`      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`);
  ok ? pass++ : fail++;
};

const tokenUsage = { inputTokens: 0, outputTokens: 0 };
const JOB = 'job-1';
async function run(jobType, input) {
  let received = null;
  globalThis.__pipeline = async (o) => {
    received = o;
    return { html: '<html></html>', tokenUsage, modelTier: 'haiku', metadata: { tokenUsage, modelTier: 'haiku' } };
  };
  s3.length = 0;
  status = undefined;
  await runJob({ jobId: JOB, userId: 'user-1', jobType, input: { prompt: 'p', instruction: 'i', revisionPrompt: 'p', revisionPlan: 'q', ...input } });
  return { s3: [...s3], status, received };
}

const FIELDS = [
  [undefined, 'approvedPlanS3Key'], [undefined, 'imageS3Key'], [undefined, 'imagesS3Key'],
  ['modify', 'htmlS3Key'], ['plan', 'htmlS3Key'], ['plan', 'revisionSpecS3Key'],
];
for (const [jobType, field] of FIELDS) {
  for (const key of ['projects/someone/p1.html', 'temp/job-2.html', `temp/${JOB}2.html`]) {
    const r = await run(jobType, { [field]: key });
    check(`a ${jobType ?? 'generate'} job refuses ${field} ${key}`, [r.s3, r.status, r.received], [[], 'failed', null]);
  }
}

// And its own objects are still read, removed and handed on.
for (const [jobType, field, part, read] of [
  [undefined, 'approvedPlanS3Key', 'plan.txt', (o) => o?.approvedPlan],
  [undefined, 'imageS3Key', 'image', (o) => o?.image],
  ['modify', 'htmlS3Key', 'html', (o) => o?.html],
  ['plan', 'revisionSpecS3Key', 'spec.txt', (o) => o?.revision?.spec],
]) {
  const key = `temp/${JOB}.${part}`;
  const r = await run(jobType, { [field]: key });
  check(`a ${jobType ?? 'generate'} job reads its own ${field}`,
    [r.s3, r.status, read(r.received)], [[`GetObject ${key}`, `DeleteObject ${key}`], 'completed', 'CONTENTS']);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
