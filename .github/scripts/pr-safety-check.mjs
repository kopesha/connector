import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { inspect, diffLines } from './pr-safety.mjs';

const file = (path, extra = {}) => ({ path, status: 'M', before: '', after: '', added: '', removed: '', ...extra });
const cases = [
  ['secrets', file('.env'), file('.env.example')],
  ['dep-source', file('package.json', { after: JSON.stringify({dependencies:{foo:'git+ssh://evil/repo'}}) }), file('package.json',{after:'{}'})],
  ['lifecycle', file('package.json', { after: JSON.stringify({scripts:{postinstall:'node bad.js'}}) }), file('package.json',{after:'{}'})],
  ['lockfile', file('package-lock.json', { after: '{}' }), file('README.md')],
  ['ci-danger', file('.github/workflows/test.yml', { added:'pull_request_target:' }), file('.github/workflows/test.yml', { added:'pull_request:' })],
  ['migrations', file('migrations/0001_init.sql'), file('migrations/0008_new.sql', {status:'A'})],
  ['self', file('.github/scripts/pr-safety.mjs'), file('src/app.ts')],
  ['money-paths', file('src/repayments.ts'), file('src/app.ts')],
  ['tests', file('test/example.test.ts', {status:'D'}), file('test/example.test.ts')],
  ['new-deps', file('package.json', { after: JSON.stringify({dependencies:{foo:'^1.0.0'}}) }), file('package.json',{after:'{}'})],
  ['ci-edit', file('Dockerfile'), file('src/app.ts')],
  ['code-risk', file('src/app.ts', {added:'eval(input)'}), file('src/app.ts', {added:'parse(input)'})],
  ['safeguards', file('src/app.ts', {removed:'safeEqual(a,b)'}), file('src/app.ts')],
  ['files', file('src/file.bin', {binary:true}), file('src/app.ts')],
  ['docker', file('Dockerfile', {added:'USER root'}), file('Dockerfile', {added:'USER node'})],
  ['scripts', file('package.json', {after:JSON.stringify({scripts:{build:'run'}})}), file('package.json',{after:'{}'})],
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

test('checks resolved sources in legacy lockfiles', () => {
  const after = JSON.stringify({dependencies:{example:{resolved:'https://example.org/package.tgz'}}});
  assert.ok(inspect([file('package-lock.json',{after})]).some(f => f.rule === 'dep-source'));
});

test('rejects malformed package and lock files', () => {
  assert.ok(inspect([file('package.json',{after:'{'})]).some(f => f.rule === 'dep-source'));
  assert.ok(inspect([file('package-lock.json',{after:'{'})]).some(f => f.rule === 'lockfile'));
});
test('blocks changed sources, workflow permissions and environment ignore removal', () => {
  const manifest = JSON.stringify({dependencies:{example:'https://example.org/a.tgz'}});
  const findings = inspect([
    file('package.json',{after:manifest}),
    file('.github/workflows/test.yml',{added:'permissions: { contents: write }'}),
    file('.gitignore',{removed:'.env'}),
  ]);
  for (const rule of ['dep-source','ci-danger','ci-edit']) assert.ok(findings.some(f => f.rule === rule && f.level === 'error'));
});
test('detects private key headers without including them in findings', () => {
  const marker = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const findings = inspect([file('src/file.ts',{added:marker})]);
  assert.ok(findings.some(f => f.rule === 'secrets'));
  assert.ok(!JSON.stringify(findings).includes(marker));
});
test('ignores unchanged dependency sources and lifecycle scripts', () => {
  const manifest = JSON.stringify({name:'@kopesha/fineract',dependencies:{foo:'^1.0.0'},scripts:{prepare:'npm run build'}});
  const findings = inspect([file('package.json',{before:manifest,after:manifest})]);
  assert.ok(!findings.some(f => ['new-deps','lifecycle','dep-source'].includes(f.rule)));
});

test('blocks lifecycle script removal', () => {
  const before = JSON.stringify({scripts:{postinstall:'node setup.js'}});
  assert.ok(inspect([file('package.json',{before,after:'{}'})]).some(f => f.rule === 'lifecycle'));
});

test('blocks workflow secret indexing', () => {
  const findings = inspect([file('.github/workflows/test.yml',{added:"run: echo ${{ secrets['TOKEN'] }}"})]);
  assert.ok(findings.some(f => f.rule === 'ci-danger'));
});

test('inspects added lines that start with plus signs', () => {
  const diff = ['--- a/example','+++ b/example','@@ -0,0 +1 @@','+++secret'].join('\n');
  assert.equal(diffLines(diff).added, '++secret');
});

test('blocks GitHub shorthand even when it starts with a digit', () => {
  const after = JSON.stringify({dependencies:{example:'123/example'}});
  assert.ok(inspect([file('package.json',{after})]).some(f => f.rule === 'dep-source'));
});
