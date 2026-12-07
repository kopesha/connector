// Source of truth: connector. Run only the base branch copy of this script.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const deps = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const life = /^(pre|post)?(install|publish|pack|prepare|prepublishOnly)$/i;
const safeSource = value => /^(?!\s*$)[A-Za-z0-9*~^<>=|.\s_-]+$/.test(value) && !/\.tgz$/i.test(value) || /^git\+https:\/\/github\.com\/kopesha\/[\w.-]+\.git#v[\w.-]+$/.test(value);
const testFile = path => /(^|\/)(__tests__|test|tests)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
const clean = s => String(s).replace(/\bS[A-Z2-7]{55}\b|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk_live_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16})\b/g, '[redacted]').replace(/[\r\n%]/g, ' ').slice(0, 300);
const parse = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };

export function inspect(files, actor = '') {
  const findings = [];
  const add = (level, rule, path, message) => findings.push({ level, rule, path, message });
  const changed = new Set(files.map(f => f.path));
  const hasTest = files.some(f => testFile(f.path));
  for (const f of files) {
    const p = f.path, a = f.added || '', before = f.before || '', after = f.after || '';
    const fail = (id, msg) => add('error', id, p, msg);
    const warn = (id, msg) => add('warning', id, p, msg);
    if (/(^|\/)\.env(?:\.[^/]*)?$/.test(p) && !/(^|\/)\.env\.example$/.test(p) && f.status !== 'D') fail('secrets', 'Environment file added or changed');
    if (/\bS[A-Z2-7]{55}\b|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk_live_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16})\b|(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*['"][A-Za-z0-9_\/-]{20,}['"]/i.test(a)) fail('secrets', 'Possible secret in added lines');
    if (/^\.github\/(?:scripts\/pr-safety\.mjs|workflows\/pr-safety\.yml)$/.test(p)) fail('self', 'Safety checker changed');
    if (/^migrations\/[^/]+\.sql$/.test(p) && f.status !== 'A') fail('migrations', 'Existing migration changed');
    if (/^\.github\/workflows\/.*\.ya?ml$/.test(p) && /pull_request_target|\bsecrets\s*(?:\.|\[)|permissions\s*:\s*write-all|\b(?:actions|attestations|checks|contents|deployments|discussions|id-token|issues|models|packages|pages|pull-requests|security-events|statuses)\s*:\s*write\b/m.test(a)) fail('ci-danger', 'Dangerous workflow permissions or trigger added');
    if (/(^|\/)package\.json$/.test(p)) {
      if (f.status !== 'D') { try { JSON.parse(after); } catch { fail('dep-source', 'Invalid package manifest'); } }
      const old = parse(before), next = parse(after), oldDeps = Object.assign({}, ...deps.map(k => old[k] || {})), newDeps = Object.assign({}, ...deps.map(k => next[k] || {}));
      for (const [name, value] of Object.entries(newDeps)) {
        if (oldDeps[name] !== value && (typeof value !== 'string' || !safeSource(value))) fail('dep-source', `Unapproved source for ${name}`);
        if (!(name in oldDeps)) warn('new-deps', `New dependency: ${name}`);
      }
      for (const name of new Set([...Object.keys(old.scripts || {}), ...Object.keys(next.scripts || {})])) if (life.test(name) && old.scripts?.[name] !== next.scripts?.[name]) fail('lifecycle', `Lifecycle script changed: ${name}`);
      for (const key of ['scripts', 'bin', 'files', 'exports']) if (JSON.stringify(old[key]) !== JSON.stringify(next[key])) warn('scripts', `Package ${key} changed`);
      if (actor !== 'dependabot[bot]' && JSON.stringify(oldDeps) !== JSON.stringify(newDeps) && !changed.has(p.replace(/package\.json$/, 'package-lock.json'))) fail('lockfile', 'Dependencies changed without their lockfile');
    }
    if (/(^|\/)package-lock\.json$/.test(p)) {
      if (f.status !== 'D') { try { JSON.parse(after); } catch { fail('lockfile', 'Invalid lockfile'); } }
      if (actor !== 'dependabot[bot]' && !changed.has(p.replace(/package-lock\.json$/, 'package.json'))) fail('lockfile', 'Lockfile changed without its package manifest');
      const old = parse(before), next = parse(after);
      const walk = (value, previous, key = 'lockfile') => {
        if (!value || typeof value !== 'object') return;
        if (typeof value.resolved === 'string' && value.resolved !== previous?.resolved && !/^https:\/\/registry\.npmjs\.org\//.test(value.resolved) && !/^git\+https:\/\/github\.com\/kopesha\/[\w.-]+\.git#(?:v[\w.-]+|[0-9a-f]{40})$/.test(value.resolved)) fail('dep-source', `Unapproved lockfile source for ${key}`);
        for (const [child, nested] of Object.entries(value)) if (nested && typeof nested === 'object') walk(nested, previous?.[child], child);
      };
      walk(next, old);
    }
    if (/^(?:src\/(?:payouts\.ts|post-repayments\.ts|repayments\.ts|loans\.ts|config\.ts|logging\.ts|webhooks\/|admin\/)|migrations\/)/.test(p)) warn('money-paths', hasTest ? 'Money or security path changed' : 'Money or security path changed without test changes');
    if (testFile(p) && (f.status === 'D' || /\.(?:only|skip)\s*\(|\b(?:test|it)\.todo\s*\(/.test(a) || ((f.removed || '').match(/\b(?:expect|assert)\s*[.(]/g) || []).length >= 5 && ((f.removed || '').match(/\b(?:expect|assert)\s*[.(]/g) || []).length > 2 * ((a.match(/\b(?:expect|assert)\s*[.(]/g) || []).length))) warn('tests', 'Test deleted, skipped, or focused');
    if (/^\.github\/|^(?:Dockerfile|\.dockerignore|\.gitignore|\.gitattributes|\.npmrc)$/.test(p)) warn('ci-edit', 'CI or build configuration changed');
    if (p === '.gitignore' && /(?:^|\n)\s*!?\.?\*?\.env/.test(f.removed || '')) fail('ci-edit', 'Environment ignore rule removed');
    for (const match of a.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) if (!before.includes(match[1])) warn('code-risk', `Review new URL host: ${match[1]}`);
    if (/\b(?:child_process|eval\s*\(|new\s+Function\s*\(|node:vm|import\s*\(|require\s*\([^'"\s])|[A-Za-z0-9+/]{201,}={0,2}|[a-fA-F0-9]{201,}/.test(a) || a.split('\n').some(line => line.length > 500)) warn('code-risk', 'Risky code pattern or long line added');
    if (/safeEqual|redactUrl|webhook.*secret|body.*check/i.test(f.removed || '')) warn('safeguards', 'Review removed security safeguards');
    if (f.binary || f.size > 204800 || /120000|100755/.test(f.mode || '') || !/^(?:src|test|tests|scripts|migrations|docs|\.github)\/|^(?:[\w.-]+|\.\w[\w.-]*)$/.test(p)) warn('files', 'Review file type, size, permissions, or location');
    if (/^Dockerfile(?:\.|$)/.test(p) && /^\s*(?:ADD\s+https?:|USER\s+root\b)|curl\b.*\|\s*(?:ba)?sh/m.test(a)) warn('docker', 'Risky Docker instruction added');
    if (/^\.github\/workflows\//.test(p)) for (const match of a.matchAll(/uses:\s*([^\s#]+)/g)) if (!/^(?:actions|github)\//.test(match[1]) && !/@[a-f0-9]{40}$/i.test(match[1])) warn('ci-edit', 'Third party action is not pinned to a commit');
  }
  return findings;
}

export function diffLines(diff) {
  const added = [], removed = [];
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@ ')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added: added.join('\n'), removed: removed.join('\n') };
}

function git(...args) { return execFileSync('git', ['-C', 'pr', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }); }
function content(ref, path) { try { return git('cat-file', 'blob', `${ref}:${path}`); } catch { return ''; } }
async function run() {
  const base = process.env.BASE_SHA, head = process.env.HEAD_SHA;
  if (!/^[a-f0-9]{40}$/.test(base || '') || !/^[a-f0-9]{40}$/.test(head || '')) throw new Error('Missing or invalid base and head SHAs');
  const raw = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, head).split('\0');
  const files = [];
  for (let i = 0; i < raw.length - 1; i += 2) {
    const status = raw[i], path = raw[i + 1];
    const diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--text', '--unified=0', base, head, '--', path);
    const { added, removed } = diffLines(diff);
    const before = status === 'A' ? '' : content(base, path), after = status === 'D' ? '' : content(head, path);
    const stats = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', base, head, '--', path);
    files.push({ status, path, added, removed, before, after, size: Buffer.byteLength(after), binary: after.includes('\0') || stats.startsWith('-\t-\t'), mode: diff });
  }
  const findings = inspect(files, process.env.GITHUB_ACTOR);
  for (const finding of findings.filter(f => f.rule === 'new-deps')) {
    const name = finding.message.slice('New dependency: '.length);
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) continue;
    try {
      const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(3000), headers: { accept: 'application/json' }, redirect: 'error' });
      if (!response.ok) throw new Error('registry unavailable');
      const pkg = await response.json();
      const lockPath = finding.path.replace(/package\.json$/, 'package-lock.json');
      const lock = parse(files.find(f => f.path === lockPath)?.after);
      const selected = lock.packages?.[`node_modules/${name}`]?.version || pkg['dist-tags']?.latest;
      const version = pkg.versions?.[selected];
      if (!version) throw new Error('registry version unavailable');
      const scripts = Object.keys(version.scripts || {}).filter(k => life.test(k));
      finding.message += `; version ${clean(selected || 'unknown')}; created ${clean(pkg.time?.created || 'unknown')}; maintainers ${Array.isArray(pkg.maintainers) ? pkg.maintainers.map(m => clean(m.name || 'unknown')).slice(0, 20).join(', ') || 'none' : 'unknown'}; lifecycle ${scripts.map(clean).join(', ') || 'none'}`;
    } catch { finding.message += '; registry lookup failed'; }
  }
  const summary = ['## PR safety', '', ...(findings.length ? findings.map(f => `- **${f.level} ${f.rule}**: ${clean(f.path)}: ${clean(f.message)}`) : ['No findings.'])].join('\n') + '\n';
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  for (const f of findings) console.log(`::${f.level} title=${f.rule}::${clean(f.path)}: ${clean(f.message)}`);
  if (findings.some(f => f.level === 'error')) process.exitCode = 1;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await run();

// Harmless checker self-protection probe.
