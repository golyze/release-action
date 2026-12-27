import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { compareVersions, describeRelease, nextVersion, parseConventionalCommit } from './release.mjs';

const script = join(import.meta.dirname, 'release.mjs');

// Stands in for GitHub: a release is "true" for a draft and "false" otherwise,
// the next list leaves out the drafts made just before, 8 is the pull request
// of a fork, conclusions has how the check of a commit ended, and FAIL makes the
// calls that start with it fail. While REST is down, "gh release view" does not
// find a published release.
const gh = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2), call = args.slice(0, 2).join(' ');
const file = process.env.GH_STATE, state = JSON.parse(readFileSync(file, 'utf8'));
const value = (name) => args[args.indexOf(name) + 1];
const fail = (text) => { console.error(text); process.exit(1); };
if (process.env.FAIL && call.startsWith(process.env.FAIL)) fail('HTTP 502');
if (call === 'release list') {
  console.log(JSON.stringify(Object.entries(state.releases).filter(([tag]) => !state.unlisted.includes(tag)).map(([tagName, isDraft]) => ({ tagName, isDraft }))));
  state.unlisted = [];
} else if (call === 'release view') {
  if (!(args[2] in state.releases) || (state.restDown && !state.releases[args[2]])) fail('release not found');
  console.log(state.releases[args[2]]);
} else if (call === 'api graphql') {
  const tag = args.find((arg) => arg.startsWith('tag=')).slice('tag='.length);
  console.log(JSON.stringify({ release: tag in state.releases ? { isDraft: state.releases[tag] } : null }));
} else if (call === 'release create') {
  if (args[3] !== '--draft' || args[4] !== '--verify-tag') fail('not a draft of a tag');
  if (args[2] in state.releases) fail('a second release of the tag');
  state.releases[args[2]] = true;
  state.unlisted.push(args[2]);
  state.notes = args.slice(2).join(' ');
} else if (call === 'api repos/{owner}/{repo}/pulls?state=open&base=main&head={owner}:release/next') console.log(state.title ? 7 : '');
else if (/^api repos\\/{owner}\\/{repo}\\/commits\\/\\w+\\/check-runs/.test(call)) {
  const conclusion = state.conclusions[call.split('/')[4]];
  const answer = { check_runs: conclusion === undefined ? [] : [{ name: 'lint', conclusion: 'success' }, { name: 'test', conclusion }] };
  process.stdout.write(execFileSync('jq', ['--raw-output', value('--jq')], { input: JSON.stringify(answer) }));
}
else if (call === 'pr list') console.log(state.fork ? 8 : state.title ? 7 : '');
else if (args[0] === 'pr' && args[2] === '8') fail('changed the pull request of a fork');
else if (call === 'pr create' || call === 'pr edit') Object.assign(state, { title: value('--title'), body: value('--body') });
else if (call === 'pr close') state.title = '';
else fail('unexpected: ' + args.join(' '));
writeFileSync(file, JSON.stringify(state));
`;

// Stands in for GitHub below the real gh, for what the action does with
// releases. The script above answers as its author believes gh does, and gh
// answers "release not found" for a published release while REST is down.
class GitHub {
  constructor(releases) {
    Object.assign(this, { releases, unlisted: [], requests: [], unknown: [], failing: -1, takesEffect: false });
  }

  async listen(t, socket) {
    const server = createServer(async (request, response) => {
      const body = await text(request);
      const fails = this.requests.push(`${request.method} ${request.url}`) - 1 === this.failing;
      const [status, answer] = fails && !this.takesEffect ? [] : this.answer(request, body ? JSON.parse(body) : {});
      response.writeHead(fails ? 502 : status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(fails ? { message: 'Server Error' } : answer));
    });
    t.after(() => server.close());
    await new Promise((resolve) => server.listen(socket, resolve));
  }

  answer({ method, url }, { query = '', variables = {}, ...input }) {
    const path = url.replace('/repos/o/r/', '');
    const found = this.releases.find(({ tag }) => tag === (variables.tagName ?? variables.tag));
    const repository = (value) => [200, { data: { repository: value } }];
    if (query.includes('release(tagName')) return repository({ release: found ? { databaseId: this.releases.indexOf(found) + 1, isDraft: found.draft } : null });
    if (query.includes('releases(')) {
      const nodes = this.releases.filter(({ tag }) => !this.unlisted.includes(tag)).map(({ tag, draft }) => ({ tagName: tag, isDraft: draft }));
      return repository({ releases: { nodes, pageInfo: { hasNextPage: false, endCursor: '' } } });
    }
    if (query.includes('__type(name: "Release")')) return [200, { data: { Release: { fields: [] } } }];
    if (query.includes('ref(qualifiedName')) return repository({ ref: { id: 'x' } });
    if (method === 'GET' && path.startsWith('releases/')) {
      const release = this.releases.find(({ tag, draft }, i) => path === `releases/${i + 1}` || (path === `releases/tags/${tag}` && !draft));
      return release ? [200, { id: this.releases.indexOf(release) + 1, tag_name: release.tag, draft: release.draft }] : [404, { message: 'Not Found' }];
    }
    if (path === 'releases/generate-notes') return [200, { name: input.tag_name, body: 'notes' }];
    if (method === 'POST' && path === 'releases') {
      this.releases.push({ tag: input.tag_name, draft: input.draft });
      this.unlisted.push(input.tag_name);
      return [201, { id: this.releases.length, tag_name: input.tag_name, draft: input.draft, assets: [] }];
    }
    if (path.startsWith('pulls?')) return [200, []];
    this.unknown.push(query || `${method} ${url}`);
    return [501, { message: 'the stand-in for GitHub does not know this request' }];
  }
}

class Repo {
  constructor(t, versionFile = 'VERSION') {
    this.dir = mkdtempSync(join(tmpdir(), 'release-'));
    t.after(() => rmSync(this.dir, { recursive: true }));
    this.versionFile = versionFile;
    this.work = join(this.dir, 'work');
    this.stateFile = join(this.dir, 'state.json');
    this.output = join(this.dir, 'output');
    this.count = 0;
    mkdirSync(join(this.dir, 'bin'));
    writeFileSync(join(this.dir, 'bin', 'gh'), gh);
    chmodSync(join(this.dir, 'bin', 'gh'), 0o755);
    this.state = { releases: {}, unlisted: [], conclusions: {}, title: '', body: '', notes: '' };
    this.env = { ...process.env, PATH: `${join(this.dir, 'bin')}:${process.env.PATH}`, GH_STATE: this.stateFile, GITHUB_OUTPUT: this.output, GIT_CONFIG_GLOBAL: '/dev/null' };
    for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(this.env, { [`GIT_${who}_NAME`]: 't', [`GIT_${who}_EMAIL`]: 't@example.invalid' });
    mkdirSync(this.work);
    this.git('init', '--quiet', '--bare', '--initial-branch=main', join(this.dir, 'origin'));
    this.git('init', '--quiet', '--initial-branch=main');
    this.git('remote', 'add', 'origin', join(this.dir, 'origin'));
    if (versionFile === 'package.json') {
      const version = { name: 'x', version: '0.0.0' };
      this.write('package.json', `${JSON.stringify({ ...version, scripts: { version: 'touch pwned' } }, null, 2)}\n`);
      this.write('package-lock.json', `${JSON.stringify({ ...version, lockfileVersion: 3, packages: { '': version } }, null, 2)}\n`);
    } else {
      this.write(versionFile, '0.0.0\n');
    }
    this.commit('ci: one', 'ci.yaml');
  }

  get state() { return JSON.parse(readFileSync(this.stateFile, 'utf8')); }
  set state(value) { writeFileSync(this.stateFile, JSON.stringify(value)); }

  git(...args) { return execFileSync('git', args, { cwd: this.work, env: this.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }

  write(name, text) {
    mkdirSync(dirname(join(this.work, name)), { recursive: true });
    writeFileSync(join(this.work, name), text);
  }

  // commit pushes a change of the named files to main.
  commit(message, ...names) {
    this.count += 1;
    for (const name of names.length ? names : ['src/a']) this.write(name, `${this.count}\n`);
    return this.save(message);
  }

  save(message) {
    this.git('add', '--all');
    this.git('commit', '--quiet', '--message', message);
    this.git('push', '--quiet', 'origin', 'main');
    return this.git('rev-parse', 'HEAD');
  }

  setVersion(version) {
    this.write(this.versionFile, `${version}\n`);
    return this.save('chore: set the version');
  }

  // merge squashes the release pull request into main.
  merge() {
    this.git('fetch', '--quiet', 'origin', 'release/next');
    this.git('merge', '--quiet', '--squash', 'FETCH_HEAD');
    this.state = { ...this.state, title: '' };
    return this.save('chore(release): next');
  }

  publish(tag) { this.state = { ...this.state, releases: { ...this.state.releases, [tag]: false } }; }

  // run runs the action on the tip of main, whose CI passed.
  run(env = {}) {
    writeFileSync(this.output, '');
    const inputs = { 'INPUT_VERSION-FILE': this.versionFile, INPUT_PATHS: ' src\n\n :(exclude)src/test\n' };
    const { status, stdout, stderr } = spawnSync(process.execPath, [script], { cwd: this.work, env: { ...this.env, ...inputs, ...env }, encoding: 'utf8' });
    this.git('checkout', '--quiet', '--force', 'main');
    return { ok: status === 0, log: stdout + stderr, tags: readFileSync(this.output, 'utf8').trim().replace(/^tags=/, '') };
  }

  // runWithRealGh runs the action with the gh of this machine, on a GitHub
  // that listens on a socket.
  async runWithRealGh(socket) {
    const config = join(this.dir, 'gh');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'config.yml'), `version: "1"\nhttp_unix_socket: ${socket}\n`);
    writeFileSync(this.output, '');
    const env = { ...this.env, PATH: process.env.PATH, GH_CONFIG_DIR: config, GH_TOKEN: 'none', GH_REPO: 'o/r', 'INPUT_VERSION-FILE': this.versionFile, INPUT_PATHS: 'src' };
    const child = spawn(process.execPath, [script], { cwd: this.work, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = new Promise((resolve) => child.on('close', resolve));
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), exit]);
    return { ok: status === 0, log: stdout + stderr, tags: readFileSync(this.output, 'utf8').trim().replace(/^tags=/, '') };
  }

  // want runs the action, and expects the drafts it hands on and the title of
  // the open release pull request.
  want(tags, title) {
    const result = this.run();
    assert.ok(result.ok, result.log);
    assert.deepEqual([result.tags, this.state.title], [tags, title]);
    return result;
  }

  tagged(tag) { return this.git('ls-remote', 'origin', `refs/tags/${tag}`).split('\t')[0]; }
  branch() { return this.git('ls-remote', 'origin', 'refs/heads/release/next').split('\t')[0]; }
}

test('the next version', () => {
  for (const [last, messages, want] of [
    ['v0.0.0', ['feat: a'], 'v0.0.1'],
    ['v0.0.3', ['feat!: a', 'feat: b', 'fix: c'], 'v0.0.4'],
    ['v0.1.0', ['feat: a', 'fix: b'], 'v0.2.0'],
    ['v0.1.0', ['fix(cli): b'], 'v0.1.1'],
    ['v0.1.0', ['revert: feat: a'], 'v0.1.1'],
    ['v0.1.3', ['perf: b', 'fix!: a'], 'v0.2.0'],
    ['v0.1.3', ['refactor: a\n\ntext\n\nBREAKING CHANGE: b'], 'v0.2.0'],
  ]) assert.equal(nextVersion(last, messages.map(parseConventionalCommit)), want, `${messages} after ${last}`);
  assert.throws(() => nextVersion('v1.4.2', [parseConventionalCommit('fix: b')]), /not decided/);
  assert.ok(compareVersions('v0.0.10', 'v0.0.9') > 0 && compareVersions('v0.1.0', 'v0.0.9') > 0 && compareVersions('v1.0.0', 'v1.0.0') === 0);
});

test('the text of the pull request', () => {
  assert.equal(describeRelease('v0.2.0', ['feat: a', 'fix!: b', 'fix: c'].map(parseConventionalCommit)), `Merging this releases v0.2.0, once CI passes on \`main\`.

## Breaking changes

- fix!: b

## Changes

- feat: a
- fix: c
`);
});

test('titles', () => {
  const check = (title) => spawnSync(process.execPath, [script], { env: { ...process.env, INPUT_TITLE: title }, encoding: 'utf8' });
  for (const title of ['feat: add a rule', 'fix(worker)!: stop it', 'chore(release): v0.0.1', 'revert: feat: add a rule', 'build(deps): update module a/b to v1.2.3']) assert.equal(check(title).status, 0, title);
  for (const title of ['Add a rule', 'Feat: add a rule', 'feature: add a rule', 'feat add a rule', 'feat:add a rule', 'feat(): add a rule', 'feat: ', 'Revert "feat: add a rule"', ' ']) {
    const { status, stdout } = check(title);
    assert.equal(status, 1, title);
    assert.match(stdout, /^::error::.*\n$/);
  }
});

test('a path to the action through a link', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(dir, { recursive: true }));
  symlinkSync(import.meta.dirname, join(dir, 'link'));
  assert.equal(spawnSync(process.execPath, [join(dir, 'link', 'release.mjs')], { env: { ...process.env, INPUT_TITLE: 'No type' } }).status, 1);
});

test('without a title or paths it does nothing', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  const { ok, log } = r.run({ INPUT_PATHS: '', INPUT_TITLE: '' });
  assert.ok(!ok && log.includes('set paths'), log);
  assert.equal(r.branch(), '');
});

test('a version file that is missing', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  assert.ok(!r.run({ 'INPUT_VERSION-FILE': 'VERSIONS' }).ok);
  assert.equal(r.branch(), '');
});

test('it uses no package', () => {
  const names = [...readFileSync(script, 'utf8').matchAll(/(?:from|import|require)\s*\(?\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.length && names.every((name) => name.startsWith('node:')), names.join());
});

test('a release', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  const merged = r.merge();
  r.want('v0.0.1', '');
  assert.equal(r.tagged('v0.0.1'), merged);
  r.publish('v0.0.1');
  r.commit('ci: two', 'ci.yaml');
  r.want('', '');
  r.commit('feat!: three');
  r.want('', 'chore(release): v0.0.2');
  assert.match(r.state.body, /## Breaking changes\n\n- feat!: three/);
  assert.doesNotMatch(r.state.body, /one/);
  r.merge();
  r.want('v0.0.2', '');
  assert.ok(r.state.notes.includes('--notes-start-tag v0.0.1 --notes ## Breaking changes\n\n- feat!: three'), r.state.notes);
});

test('a release of an npm package', (t) => {
  const r = new Repo(t, 'package.json');
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  assert.equal(r.git('diff', '--name-only', 'main', 'origin/release/next'), 'package-lock.json\npackage.json');
  const merged = r.merge();
  for (const name of ['package.json', 'package-lock.json']) assert.equal(JSON.parse(readFileSync(join(r.work, name), 'utf8')).version, '0.0.1');
  r.want('v0.0.1', '');
  assert.equal(r.tagged('v0.0.1'), merged);
  assert.ok(!existsSync(join(r.work, 'pwned')), 'npm ran a script of the package');
});

test('files that reach no user', (t) => {
  const r = new Repo(t);
  r.commit('fix: one', 'src/test/a');
  r.commit('feat!: two', 'docs/a');
  r.commit('refactor: three');
  r.want('', '');
  r.commit('refactor!: four');
  r.want('', 'chore(release): v0.0.1');
});

// The workflow runs only after CI passed, so a version waits until then.
test('CI fails on the merged version', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  r.merge();
  const fixed = r.commit('fix: two');
  r.want('v0.0.1', '');
  assert.equal(r.tagged('v0.0.1'), fixed);
});

test('main has moved on', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  r.merge();
  r.git('push', '--quiet', 'origin', `${r.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'fix: two')}:main`);
  r.want('', '');
  assert.equal(r.tagged('v0.0.1'), '');
});

test('a branch whose name ends like main', (t) => {
  const r = new Repo(t);
  const old = r.commit('feat: one');
  r.git('push', '--quiet', 'origin', `${old}:refs/heads/a/refs/heads/main`);
  r.commit('fix: two');
  r.want('', 'chore(release): v0.0.1');
});

test('an interrupted run', (t) => {
  for (const step of ['api graphql', 'release create', 'release list', 'api repos', 'pr create']) {
    const r = new Repo(t);
    r.commit('feat: one');
    r.want('', 'chore(release): v0.0.1');
    const merged = r.merge();
    const drafted = step === 'api repos';
    // Only a run with a new change opens a pull request.
    if (step === 'pr create') {
      r.want('v0.0.1', '');
      r.commit('fix: two');
    }
    const failed = r.run({ FAIL: step });
    assert.ok(!failed.ok, step);
    if (drafted || step === 'pr create') assert.equal(failed.tags, 'v0.0.1', step);
    r.want('v0.0.1', step === 'pr create' ? 'chore(release): v0.0.2' : '');
    assert.equal(r.tagged('v0.0.1'), merged);
  }
});

// A version whose publication failed is handed on along with the next one, even
// when the run that tagged it stopped before the draft.
test('a skipped publication', (t) => {
  for (const FAIL of ['', 'release create']) {
    const r = new Repo(t);
    r.commit('feat!: one');
    r.setVersion('0.0.1');
    // A draft that a person made has no tag yet.
    r.state = { ...r.state, releases: { 'v9.0.0': true } };
    assert.equal(r.run({ FAIL }).ok, !FAIL);
    r.commit('fix: two');
    r.setVersion('0.0.2');
    r.want('v0.0.2 v0.0.1', '');
    r.publish('v0.0.2');
    r.want('v0.0.1', '');
  }
});

test('a version set by hand', (t) => {
  for (const [version, ok, tag] of [['0.0.2', true, 'v0.0.2'], ['0.1.0', true, 'v0.1.0'], ['1.0.0', true, 'v1.0.0'], ['0.0.3', false, ''], ['0.2.0', false, ''], ['v0.1.0', false, ''], ['next', false, ''], ['0.0.0', true, '']]) {
    const r = new Repo(t);
    r.commit('feat: one');
    r.setVersion('0.0.1');
    r.want('v0.0.1', '');
    r.publish('v0.0.1');
    r.setVersion(version);
    const result = r.run();
    assert.deepEqual([result.ok, result.tags], [ok, tag], `${version}: ${result.log}`);
  }
});

test('a version set by hand closes the pull request', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  r.setVersion('0.1.0');
  r.want('v0.1.0', '');
  r.publish('v0.1.0');
  r.commit('feat: two');
  r.want('', 'chore(release): v0.2.0');
});

test('a pull request that is right is left alone', (t) => {
  for (const file of ['VERSION', 'package.json']) {
    const r = new Repo(t, file);
    r.commit('feat: one');
    r.want('', 'chore(release): v0.0.1');
    const before = r.branch();
    r.commit('fix: two');
    r.want('', 'chore(release): v0.0.1');
    assert.equal(r.branch(), before);
    assert.match(r.state.body, /- feat: one\n- fix: two/);
  }
});

test('a pull request that failed is tested again once main has moved', (t) => {
  // null is a check that still runs.
  for (const [conclusion, isPushed] of [['failure', true], ['timed_out', true], ['success', false], ['cancelled', false], [null, false]]) {
    const r = new Repo(t);
    r.commit('feat: one');
    r.want('', 'chore(release): v0.0.1');
    const before = r.branch();
    r.state = { ...r.state, conclusions: { [before]: conclusion } };
    // Within the same second, a push would give the same commit again.
    const { ok, log } = r.run({ GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z' });
    assert.ok(ok, log);
    assert.equal(r.branch(), before, `${conclusion}, the same main`);
    const main = r.commit('test: two', 'test/a');
    r.want('', 'chore(release): v0.0.1');
    assert.equal(r.git('rev-parse', `${r.branch()}^`) === main, isPushed, `${conclusion}, a new main`);
  }
});

test('a pull request is put right', (t) => {
  const r = new Repo(t, 'package.json');
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  const add = (name, change) => {
    r.git('fetch', '--quiet', 'origin', 'release/next');
    r.git('switch', '--quiet', '--force-create', 'other', 'FETCH_HEAD');
    r.write(name, change(existsSync(join(r.work, name)) ? readFileSync(join(r.work, name), 'utf8') : ''));
    r.git('add', '--all');
    r.git('commit', '--quiet', '--message', 'fix: more');
    r.git('push', '--quiet', 'origin', 'other:release/next');
    r.git('switch', '--quiet', 'main');
  };
  // The second one is in a file that the pull request changes anyway.
  for (const [name, change] of [['src/b', () => 'b'], ['package.json', (text) => text.replace('touch pwned', 'other')]]) {
    add(name, change);
    r.want('', 'chore(release): v0.0.1');
    assert.equal(r.git('diff', '--name-only', 'main', 'origin/release/next'), 'package-lock.json\npackage.json');
    assert.ok(r.git('show', 'origin/release/next:package.json').includes('touch pwned'));
  }
});

test('other tags', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.setVersion('0.0.10');
  for (const tag of ['v0.0.9', 'v0.0.10', 'v0.0.2', 'v1', 'v0.0.11-rc.1']) r.git('tag', tag);
  r.publish('v0.0.10');
  r.commit('fix: two');
  r.git('tag', 'release/next');
  // A tag that is not on main counts neither as the last one nor as a draft.
  r.git('tag', 'v0.0.12', r.git('commit-tree', 'HEAD^{tree}', '-m', 'elsewhere'));
  r.state = { ...r.state, releases: { ...r.state.releases, 'v0.0.12': true } };
  r.want('', 'chore(release): v0.0.11');
});

test('hostile messages', (t) => {
  const r = new Repo(t);
  r.commit('fix: $(touch pwned) `touch pwned` ; touch pwned\n\nx\x1ey\x1f\ntags=v9.9.9');
  r.commit('fix: --draft=false');
  r.commit('fix: a\rtags=v9.9.9');
  r.want('', 'chore(release): v0.0.1');
  assert.ok(!r.state.body.includes('\r'));
  assert.equal(r.state.body.match(/^- /gm).length, 3);
  r.merge();
  r.want('v0.0.1', '');
  assert.equal(r.git('ls-remote', '--tags', 'origin').split('\n').length, 1);
  assert.ok(!existsSync(join(r.work, 'pwned')));
});

test('a draft that the list of releases leaves out', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.setVersion('0.0.1');
  r.want('v0.0.1', '');
  r.state = { ...r.state, unlisted: ['v0.0.1'] };
  r.want('v0.0.1', '');
});

test('REST is down after a release was published', (t) => {
  const r = new Repo(t);
  r.commit('feat: one');
  r.setVersion('0.0.1');
  r.want('v0.0.1', '');
  r.publish('v0.0.1');
  r.state = { ...r.state, restDown: true };
  r.want('', '');
});

test('a pull request from the branch of a fork with the same name', (t) => {
  const r = new Repo(t);
  r.state = { ...r.state, fork: true };
  r.commit('feat: one');
  r.want('', 'chore(release): v0.0.1');
  r.commit('fix: two');
  r.want('', 'chore(release): v0.0.1');
});

test('the notes of an interrupted run leave out later changes', (t) => {
  const r = new Repo(t);
  r.commit('feat!: one');
  r.setVersion('0.0.1');
  assert.ok(!r.run({ FAIL: 'release create' }).ok);
  r.commit('feat!: later');
  r.want('v0.0.1', 'chore(release): v0.0.2');
  assert.match(r.state.notes, /feat!: one/);
  assert.doesNotMatch(r.state.notes, /later/);
});

// GitHub fails once, on each request of a release in turn, also after a write
// took effect. The next run must end where a run without a failure does.
test('one failed request to GitHub, with the real gh', async (t) => {
  const release = async (name, failing, takesEffect) => {
    const r = new Repo(t);
    r.commit('feat: one');
    r.setVersion('0.0.1');
    r.git('tag', 'v0.0.1');
    r.git('push', '--quiet', 'origin', 'v0.0.1');
    r.setVersion('0.0.2');
    const github = new GitHub([{ tag: 'v0.0.1', draft: false }]);
    const socket = join(r.dir, 'socket');
    await github.listen(t, socket);
    Object.assign(github, { failing, takesEffect });
    const first = await r.runWithRealGh(socket);
    const requests = [...github.requests];
    Object.assign(github, { failing: -1, unlisted: [] });
    const last = failing < 0 ? first : await r.runWithRealGh(socket);
    assert.deepEqual(github.unknown, []);
    assert.ok(last.ok, `${name}: ${last.log}`);
    assert.deepEqual([last.tags, github.releases], ['v0.0.2', [{ tag: 'v0.0.1', draft: false }, { tag: 'v0.0.2', draft: true }]], name);
    return requests;
  };
  const requests = await release('no failure', -1);
  const created = requests.indexOf('POST /repos/o/r/releases');
  assert.ok(created >= 0, requests.join('\n'));
  await Promise.all(requests.map((request, i) => release(`${request} (request ${i + 1}) fails`, i, false)));
  await release('the draft is made, but the answer is lost', created, true);
});
