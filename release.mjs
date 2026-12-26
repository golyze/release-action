// Keeps the release pull request, and tags and drafts what it merged. It runs
// on the commit of main whose CI passed. The version file and the tags are the
// state, so a run makes up for an earlier one that failed. It holds a token
// that can write, so it uses git, gh, npm and Node.js, and no package.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const branch = 'release/next';
const releasing = ['feat', 'fix', 'perf', 'revert'];
const others = ['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test'];

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 28 }).trim();
const git = (...args) => run('git', args);
const gh = (...args) => run('gh', args);
const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

// parse returns nothing for a message that is not a Conventional Commit.
export function parse(message) {
  const subject = message.trim().split(/[\r\n]/)[0].trim();
  const [, type, bang] = /^([a-z]+)(?:\([^()]+\))?(!)?: \S.*$/s.exec(subject) ?? [];
  if (![...releasing, ...others].includes(type)) return undefined;
  return { type, subject, breaking: bang === '!' || /^BREAKING[ -]CHANGE: /m.test(message) };
}

const isVersion = (tag) => /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag);
const numbers = (version) => version.slice(1).split('.').map(Number);

export function compare(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// A tag cannot be taken back, so a slip in the version file must not skip any.
export function successors(version) {
  const [major, minor, patch] = numbers(version);
  return [`v${major}.${minor}.${patch + 1}`, `v${major}.${minor + 1}.0`, `v${major + 1}.0.0`];
}

// v0.0.x is for trying the release itself, so only a person leaves it, by
// setting the version.
export function next(last, changes) {
  if (!last.startsWith('v0.')) throw new Error(`how the version goes up after ${last} is not decided; set it by hand`);
  const minor = !last.startsWith('v0.0.') && changes.some((c) => c.breaking || c.type === 'feat');
  return successors(last)[minor ? 1 : 0];
}

export function changesSince(tag, paths, commit = 'HEAD') {
  const range = tag ? `${tag}..${commit}` : commit;
  const log = git('log', '--first-parent', '--reverse', '-z', '--format=%B', range, '--', ...paths);
  return log.split('\0').map(parse).filter((c) => c && (c.breaking || releasing.includes(c.type)));
}

const section = (title, changes) => (changes.length ? `## ${title}\n\n${changes.map((c) => `- ${c.subject}\n`).join('')}` : '');

export function describe(version, changes) {
  return [
    `Merging this releases ${version}, once CI passes on \`main\`.\n`,
    section('Breaking changes', changes.filter((c) => c.breaking)),
    section('Changes', changes.filter((c) => !c.breaking)),
  ].filter(Boolean).join('\n');
}

export function checkTitle(title) {
  if (parse(title)) return;
  throw new Error(`the title "${title}" does not follow Conventional Commits
Change it to "type: summary" or "type(scope): summary", with "!" before the colon for a breaking change.
These types make a release when they change what reaches users: ${releasing.join(', ')}
These do not: ${others.join(', ')}`);
}

function readVersion(file) {
  const text = readFileSync(file, 'utf8');
  const version = `v${basename(file) === 'package.json' ? JSON.parse(text).version : text.trim()}`;
  if (!isVersion(version)) throw new Error(`${file} has no version such as 1.2.3`);
  return version;
}

function writeVersion(file, version) {
  if (basename(file) === 'package.json') {
    run('npm', ['version', '--no-git-tag-version', '--ignore-scripts', version], dirname(file));
  } else {
    writeFileSync(file, `${version.slice(1)}\n`);
  }
}

// draft drafts the release of the newest tag, unless there is one, and returns
// whether it is still a draft. It follows the tag, so that the notes cover what
// the tag holds even when a run stops between the two.
function draft([tag, previous], paths) {
  if (!tag) return false;
  // Not from the list of releases, which can leave out a draft made just
  // before: the tag would get a second one.
  const view = spawnSync('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'], { encoding: 'utf8' });
  if (view.status === 0) return view.stdout.trim() === 'true';
  if (!view.stderr?.includes('release not found')) throw new Error(`cannot read the release ${tag}: ${view.stderr ?? view.error}`);
  const args = ['--draft', '--verify-tag', '--title', tag, '--generate-notes'];
  if (previous) args.push('--notes-start-tag', previous);
  const breaking = changesSince(previous, paths, tag).filter((c) => c.breaking);
  if (breaking.length) args.push('--notes', section('Breaking changes', breaking));
  gh('release', 'create', tag, ...args);
  return true;
}

// The comparison is on what a merge would give, because a commit that someone
// added to the branch can change more than the version.
function isUpToDate(commit) {
  try {
    git('fetch', '--quiet', 'origin', `refs/heads/${branch}`);
    return git('merge-tree', '--write-tree', `${commit}^`, 'FETCH_HEAD') === git('rev-parse', `${commit}^{tree}`);
  } catch {
    return false;
  }
}

function propose(version, changes, versionFile, open) {
  git('switch', '--quiet', '--force-create', branch);
  writeVersion(versionFile, version);
  git('commit', '--quiet', '--all', '--message', `chore(release): ${version}`);
  if (!open || !isUpToDate('HEAD')) git('push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`);
  const text = ['--title', `chore(release): ${version}`, '--body', describe(version, changes)];
  if (open) gh('pr', 'edit', open, ...text);
  else gh('pr', 'create', '--base', 'main', '--head', branch, ...text);
  console.log('proposed', version);
}

function release(versionFile, paths) {
  if (!paths.length) throw new Error('set paths to the files that reach users, or title to check a title');
  // A newer commit has a run of its own. This one could only undo what that
  // run does.
  // ls-remote also lists other refs that end with the name it is given.
  if (!lines(git('ls-remote', 'origin', 'refs/heads/main')).includes(`${git('rev-parse', 'HEAD')}\trefs/heads/main`)) {
    console.log('main has moved on; its own run follows');
    return;
  }
  const tags = lines(git('tag', '--merged', 'HEAD')).filter(isVersion).sort(compare).reverse();
  // Also before the next tag: a run may have stopped after the last one.
  let isDraft = draft(tags, paths);

  const merged = readVersion(versionFile);
  const last = tags[0] ?? 'v0.0.0';
  if (compare(merged, last) > 0) {
    if (!successors(last).includes(merged)) {
      throw new Error(`${versionFile} has ${merged} after ${last}; expected one of ${successors(last).join(', ')}`);
    }
    git('push', '--quiet', 'origin', `HEAD:refs/tags/${merged}`);
    git('tag', '--force', merged);
    console.log('tagged', merged);
    tags.unshift(merged);
    isDraft = draft(tags, paths);
  }
  // Before the pull request, whose failure must not hold back a tagged version.
  const releases = JSON.parse(gh('release', 'list', '--limit', '1000', '--json', 'tagName,isDraft'));
  const drafts = tags.filter((tag) => (tag === tags[0] ? isDraft : releases.some((r) => r.isDraft && r.tagName === tag)));
  appendFileSync(process.env.GITHUB_OUTPUT, `tags=${drafts.join(' ')}\n`);

  const changes = changesSince(tags[0], paths);
  // Not `gh pr list --head`: it takes no owner, and the branch of a fork can
  // have the same name.
  const open = gh('api', `repos/{owner}/{repo}/pulls?state=open&base=main&head={owner}:${branch}`, '--jq', '.[0].number // empty');
  if (changes.length) {
    propose(next(tags[0] ?? 'v0.0.0', changes), changes, versionFile, open);
  } else {
    console.log('no change to release after', tags[0] ?? 'the first commit');
    if (open) gh('pr', 'close', open);
  }
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { INPUT_TITLE: title, 'INPUT_VERSION-FILE': versionFile, INPUT_PATHS: paths = '' } = process.env;
  try {
    if (title) checkTitle(title);
    else release(versionFile || 'package.json', lines(paths));
  } catch (error) {
    const text = error.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    console.log(`::error::${text}`);
    process.exitCode = 1;
  }
}
