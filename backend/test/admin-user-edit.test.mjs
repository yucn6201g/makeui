// Who may disable, re-enable or rename whom, through PATCH /admin/users/:username.
//
// A group administrator may do it to the people in their group, and an account
// administrator can be in that group too. The other admin routes refuse to act
// upwards in mayActOnUser, which takes a `sub`; this one is addressed by username
// and checked the group alone, so the person who runs the account could be locked
// out of it from inside the group.
//
// And whose budget they may set, through POST /admin/usage/limit. A group
// administrator divides the group's budget among its members, themselves included,
// so without one there is nothing to divide: it read as no ceiling, and any number
// at all was accepted.
//
// The real handler runs here. Only the token check and the AWS clients are faked,
// and every write is recorded: a refusal that came after the write would still
// answer 403.
//
//   node test/admin-user-edit.test.mjs      (from backend/)
import * as esbuild from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

process.env.COGNITO_USER_POOL_ID = 'ap-northeast-1_test';
process.env.COGNITO_CLIENT_ID = 'test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist/admin-user-edit.test.mjs');
await esbuild.build({
  entryPoints: [path.join(root, 'src/handlers/lambda-handler.ts')],
  bundle: true, platform: 'node', format: 'esm', outfile: out,
  // External, so the bundle and this file share the clients patched below.
  external: ['@aws-sdk/*'],
  loader: { '.txt': 'text' }, logLevel: 'error',
  banner: { js: "import{createRequire}from'module';const require=createRequire(import.meta.url);" },
  plugins: [{
    name: 'stub-jwt',
    setup(b) {
      b.onResolve({ filter: /^aws-jwt-verify$/ }, () => ({ path: 'jwt', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const CognitoJwtVerifier = { create: () => ({ verify: async () => globalThis.__claims }) };',
      }));
    },
  }],
});

const GROUPS = {
  admin: ['root@example.com', 'boss@example.com'],
  'grp:acme': ['boss@example.com', 'lead@example.com', 'member@example.com'],
  'grpadm:acme': ['lead@example.com'],
  'grp:other': ['outsider@example.com'],
};
const groupsOf = (user) => Object.keys(GROUPS).filter((g) => GROUPS[g].includes(user));
let writes = [];
let lookupFails = false;
CognitoIdentityProviderClient.prototype.send = async ({ constructor, input }) => {
  const name = constructor.name.replace('Command', '');
  if (name === 'ListUsersInGroup') return { Users: (GROUPS[input.GroupName] ?? []).map((Username) => ({ Username })) };
  if (name === 'ListUsers') return { Users: [{ Username: /sub-of-([^"]+)/.exec(input.Filter)[1] }] };
  if (name === 'AdminListGroupsForUser') {
    if (lookupFails) throw new Error('throttled');
    return { Groups: groupsOf(input.Username).map((GroupName) => ({ GroupName })) };
  }
  writes.push(`${name} ${input.Username}`);
  return {};
};
let groupBudget;
DynamoDBClient.prototype.send = async ({ constructor, input }) => {
  if (constructor.name === 'GetItemCommand') {
    if (groupBudget === 'unreadable') throw new Error('throttled');
    return groupBudget === undefined ? {} : { Item: { monthlyTokenLimit: { N: String(groupBudget) } } };
  }
  writes.push(`${input.Key.pk.S} = ${input.ExpressionAttributeValues[':limit'].N}`);
  return {};
};
const { handler } = await import(pathToFileURL(out).href);

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log(`      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`);
  ok ? pass++ : fail++;
};

async function call(caller, method, route, body) {
  globalThis.__claims = { sub: `sub-of-${caller}`, email: caller, 'cognito:groups': groupsOf(caller) };
  writes = [];
  const res = await handler({
    headers: { authorization: 'Bearer x' }, body: JSON.stringify(body),
    requestContext: { http: { method, path: route } },
  }, {});
  return [res.statusCode, writes];
}
const patch = (caller, target, body) => call(caller, 'PATCH', `/admin/users/${encodeURIComponent(target)}`, body);
const setBudget = (caller, target, limit) => call(caller, 'POST', '/admin/usage/limit', { userId: `sub-of-${target}`, limit });

const EDITS = [
  ['disable', { enabled: false }, 'AdminDisableUser'],
  ['re-enable', { enabled: true }, 'AdminEnableUser'],
  ['rename', { displayName: '山田' }, 'AdminUpdateUserAttributes'],
];
const [ROOT, BOSS, LEAD, MEMBER, OUTSIDER] = ['root', 'boss', 'lead', 'member', 'outsider'].map((n) => `${n}@example.com`);
for (const [verb, body, command] of EDITS) {
  const done = (target) => [200, [`${command} ${target}`]];
  const refused = [403, []];
  check(`a group administrator may not ${verb} an account administrator in their group`, await patch(LEAD, BOSS, body), refused);
  check(`  and may ${verb} an ordinary member of it`, await patch(LEAD, MEMBER, body), done(MEMBER));
  check(`  but not somebody in another group`, await patch(LEAD, OUTSIDER, body), refused);
  check(`an account administrator may ${verb} another one`, await patch(ROOT, BOSS, body), done(BOSS));
  check(`an ordinary user may not ${verb} anybody`, await patch(MEMBER, LEAD, body), refused);
}

// Not knowing who the target is must not read as "not an administrator".
lookupFails = true;
check('a role that cannot be looked up changes nobody', (await patch(LEAD, BOSS, { enabled: false }))[1], []);
lookupFails = false;

const saved = (target, limit) => [200, [`USER#sub-of-${target} = ${limit}`]];
for (const [state, value] of [['has no budget', undefined], ['is unlimited', -1]]) {
  groupBudget = value;
  for (const [who, target] of [['their own', LEAD], ["a member's", MEMBER]]) {
    for (const limit of [1, Number.MAX_SAFE_INTEGER]) {
      check(`when the group ${state}, its administrator may not set ${who} budget to ${limit}`, await setBudget(LEAD, target, limit), [403, []]);
    }
  }
  check('  and the account administrator may', await setBudget(ROOT, MEMBER, 1), saved(MEMBER, 1));
}

groupBudget = 5_000_000;
check('a group budget can be divided, up to all of it', await setBudget(LEAD, MEMBER, 5_000_000), saved(MEMBER, 5_000_000));
check('  the administrator taking a share too', await setBudget(LEAD, LEAD, 1_000_000), saved(LEAD, 1_000_000));
check('  but not past it', await setBudget(LEAD, MEMBER, 5_000_001), [400, []]);
check('  nor to unlimited', await setBudget(LEAD, MEMBER, -1), [403, []]);
check('  nor for an account administrator in the group', await setBudget(LEAD, BOSS, 1), [403, []]);
check('the account administrator is not held to it', await setBudget(ROOT, MEMBER, -1), saved(MEMBER, -1));

groupBudget = 'unreadable';
check('a group budget that cannot be read changes nothing', await setBudget(LEAD, MEMBER, 1), [503, []]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
