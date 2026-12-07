import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { inspect } from './pr-safety.mjs';

const file = (path, extra = {}) => ({ path, status: 'M', before: '', after: '', added: '', removed: '', ...extra });
const cases = [
  ['secrets', file('.env'), file('.env.example')],
  ['dep-source', file('package.json', { after: JSON.stringify({dependencies:{foo:'git+ssh://evil/repo'}}) }), file('package.json')],
  ['lifecycle', file('package.json', { after: JSON.stringify({scripts:{postinstall:'node bad.js'}}) }), file('package.json')],
  ['lockfile', file('package-lock.json', { after: '{}' }), file('README.md')],
  ['ci-danger', file('.github/workflows/test.yml', { added:'pull_request_target:' }), file('.github/workflows/test.yml', { added:'pull_request:' })],
  ['migrations', file('migrations/0001_init.sql'), file('migrations/0008_new.sql', {status:'A'})],
  ['self', file('.github/scripts/pr-safety.mjs'), file('src/app.ts')],
  ['money-paths', file('src/repayments.ts'), file('src/app.ts')],
  ['tests', file('test/example.test.ts', {status:'D'}), file('test/example.test.ts')],
  ['new-deps', file('package.json', { after: JSON.stringify({dependencies:{foo:'^1.0.0'}}) }), file('package.json')],
  ['ci-edit', file('Dockerfile'), file('src/app.ts')],
  ['code-risk', file('src/app.ts', {added:'eval(input)'}), file('src/app.ts', {added:'parse(input)'})],
  ['safeguards', file('src/app.ts', {removed:'safeEqual(a,b)'}), file('src/app.ts')],
  ['files', file('src/file.bin', {binary:true}), file('src/app.ts')],
  ['docker', file('Dockerfile', {added:'USER root'}), file('Dockerfile', {added:'USER node'})],
  ['scripts', file('package.json', {after:JSON.stringify({scripts:{build:'run'}})}), file('package.json')],
];
for (const [rule, bad, good] of cases) test(rule, () => {
  assert.ok(inspect([bad]).some(f => f.rule === rule), 'expected finding');
  assert.ok(!inspect([good]).some(f => f.rule === rule), 'unexpected finding');
});
test('allows the existing library prepare command', () => {
  const after = JSON.stringify({name:'@kopesha/stellar',scripts:{prepare:'npm run build'}});
  assert.ok(!inspect([file('package.json',{before:after, after})]).some(f => f.rule === 'lifecycle'));
  assert.ok(inspect([file('package.json',{after})]).some(f => f.rule === 'lifecycle'));
});
test('does not include matched secrets in findings', () => {
  const value = 'S' + 'A'.repeat(55);
  assert.ok(!JSON.stringify(inspect([file('src/x.ts',{added:value})])).includes(value));
});
