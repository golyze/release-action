import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const releaseBranch = 'release/next';
const releasingTypes = ['feat', 'fix', 'perf', 'revert'];
const otherTypes = ['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test'];

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 28 }).trim();
const git = (...args) => run('git', args);
const gh = (...args) => run('gh', args);
const nonEmptyLines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

export function parseConventionalCommit(message) {
  const subject = message.trim().split(/[\r\n]/)[0].trim();
  const [, type, bang] = /^([a-z]+)(?:\([^()]+\))?(!)?: \S.*$/s.exec(subject) ?? [];
  if (![...releasingTypes, ...otherTypes].includes(type)) return undefined;
  return { type, subject, breaking: bang === '!' || /^BREAKING[ -]CHANGE: /m.test(message) };
}

const makesRelease = ({ type, breaking }) => breaking || releasingTypes.includes(type);

export function checkTitle(title) {
  if (parseConventionalCommit(title)) return;
  throw new Error(`the title "${title}" does not follow Conventional Commits
Change it to "type: summary" or "type(scope): summary", with "!" before the colon for a breaking change.
These types make a release when they change what reaches users: ${releasingTypes.join(', ')}
These do not: ${otherTypes.join(', ')}`);
}

const isVersion = (text) => /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(text);
const versionNumbers = (version) => version.slice(1).split('.').map(Number);

export function compareVersions(a, b) {
  const [x, y] = [versionNumbers(a), versionNumbers(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function successors(version) {
  const [major, minor, patch] = versionNumbers(version);
  return { patch: `v${major}.${minor}.${patch + 1}`, minor: `v${major}.${minor + 1}.0`, major: `v${major + 1}.0.0` };
}

export function nextVersion(last, changes) {
  if (!last.startsWith('v0.')) throw new Error(`how the version goes up after ${last} is not decided; set it by hand`);
  const { patch, minor } = successors(last);
  const leavesTrialOnlyByHand = last.startsWith('v0.0.');
  const raisesMinor = changes.some(({ type, breaking }) => breaking || type === 'feat');
  return raisesMinor && !leavesTrialOnlyByHand ? minor : patch;
}

function assertIsDirectSuccessor({ version, last, versionFile }) {
  const allowed = Object.values(successors(last));
  if (!allowed.includes(version)) throw new Error(`${versionFile} has ${version} after ${last}; expected one of ${allowed.join(', ')}`);
}

const isPackageJson = (file) => basename(file) === 'package.json';

function readVersion(file) {
  const text = readFileSync(file, 'utf8');
  const version = `v${isPackageJson(file) ? JSON.parse(text).version : text.trim()}`;
  if (!isVersion(version)) throw new Error(`${file} has no version such as 1.2.3`);
  return version;
}

function writeVersion(file, version) {
  if (isPackageJson(file)) run('npm', ['version', '--no-git-tag-version', '--ignore-scripts', version], dirname(file));
  else writeFileSync(file, `${version.slice(1)}\n`);
}

const markdownSection = (title, changes) =>
  changes.length ? `## ${title}\n\n${changes.map(({ subject }) => `- ${subject}\n`).join('')}` : '';
const breakingChangesSection = (changes) => markdownSection('Breaking changes', changes.filter(({ breaking }) => breaking));

export function describeRelease(version, changes) {
  return [
    `Merging this releases ${version}, once CI passes on \`main\`.\n`,
    breakingChangesSection(changes),
    markdownSection('Changes', changes.filter(({ breaking }) => !breaking)),
  ].filter(Boolean).join('\n');
}

function commitOnOrigin(fullRef) {
  const refsEndingInName = nonEmptyLines(git('ls-remote', 'origin', fullRef)).map((line) => line.split('\t'));
  const [commit] = refsEndingInName.find(([, ref]) => ref === fullRef) ?? [];
  return commit;
}

const isTipOfMain = () => commitOnOrigin('refs/heads/main') === git('rev-parse', 'HEAD');

const versionTagsNewestFirst = () =>
  nonEmptyLines(git('tag', '--merged', 'HEAD')).filter(isVersion).sort(compareVersions).reverse();

function releasingChanges({ after, upTo = 'HEAD', paths }) {
  const range = after ? `${after}..${upTo}` : upTo;
  const log = git('log', '--first-parent', '--reverse', '-z', '--format=%B', range, '--', ...paths);
  return log.split('\0').map(parseConventionalCommit).filter((commit) => commit && makesRelease(commit));
}

function tagHead(version) {
  git('push', '--quiet', 'origin', `HEAD:refs/tags/${version}`);
  git('tag', '--force', version);
  console.log('tagged', version);
}

function pushedBranchMergesTo({ expected, base }) {
  try {
    git('fetch', '--quiet', 'origin', `refs/heads/${releaseBranch}`);
    return git('merge-tree', '--write-tree', base, 'FETCH_HEAD') === git('rev-parse', `${expected}^{tree}`);
  } catch {
    return false;
  }
}

const hasFailedCheck = (commit) =>
  gh('api', `repos/{owner}/{repo}/commits/${commit}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | .name') !== '';

function pushedBranchFailedOnOlderMain(main) {
  const pushed = commitOnOrigin(`refs/heads/${releaseBranch}`);
  const isBehind = git('merge-base', pushed, main) !== git('rev-parse', main);
  return isBehind && hasFailedCheck(pushed);
}

function currentReleaseStatus(tag) {
  const query = 'query($owner: String!, $name: String!, $tag: String!) { repository(owner: $owner, name: $name) { release(tagName: $tag) { isDraft } } }';
  const repository = gh('api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `tag=${tag}`, '-f', `query=${query}`, '--jq', '.data.repository');
  const { release } = JSON.parse(repository);
  if (release === null) return 'missing';
  return release.isDraft ? 'draft' : 'published';
}

function createDraft({ tag, previousTag, paths }) {
  const breakingChanges = breakingChangesSection(releasingChanges({ after: previousTag, upTo: tag, paths }));
  gh(
    'release', 'create', tag, '--draft', '--verify-tag', '--title', tag, '--generate-notes',
    ...(previousTag ? ['--notes-start-tag', previousTag] : []),
    ...(breakingChanges ? ['--notes', breakingChanges] : []),
  );
}

function ensureNewestHasRelease([tag, previousTag], paths) {
  if (!tag) return {};
  const status = currentReleaseStatus(tag);
  if (status !== 'missing') return { [tag]: status };
  createDraft({ tag, previousTag, paths });
  return { [tag]: 'draft' };
}

const draftTagsInLaggingList = () =>
  JSON.parse(gh('release', 'list', '--limit', '1000', '--json', 'tagName,isDraft')).filter(({ isDraft }) => isDraft).map(({ tagName }) => tagName);

const openReleasePullRequestIgnoringForks = () =>
  gh('api', `repos/{owner}/{repo}/pulls?state=open&base=main&head={owner}:${releaseBranch}`, '--jq', '.[0].number // empty');

function proposeRelease({ version, changes, versionFile, openNumber }) {
  const title = `chore(release): ${version}`;
  git('switch', '--quiet', '--force-create', releaseBranch);
  writeVersion(versionFile, version);
  git('commit', '--quiet', '--all', '--message', title);
  const pushedBranchIsEquivalent = openNumber && pushedBranchMergesTo({ expected: 'HEAD', base: 'HEAD^' });
  // A re-run of the failed checks would test the old main again.
  if (!pushedBranchIsEquivalent || pushedBranchFailedOnOlderMain('HEAD^')) git('push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${releaseBranch}`);
  const text = ['--title', title, '--body', describeRelease(version, changes)];
  if (openNumber) gh('pr', 'edit', openNumber, ...text);
  else gh('pr', 'create', '--base', 'main', '--head', releaseBranch, ...text);
  console.log('proposed', version);
}

function tagMergedVersion(versionFile, last = 'v0.0.0') {
  const version = readVersion(versionFile);
  if (compareVersions(version, last) <= 0) return undefined;
  assertIsDirectSuccessor({ version, last, versionFile });
  tagHead(version);
  return version;
}

function tagAndDraftMergedVersion({ versionFile, paths }) {
  const earlierTags = versionTagsNewestFirst();
  const earlierStatus = ensureNewestHasRelease(earlierTags, paths);
  const mergedVersion = tagMergedVersion(versionFile, earlierTags[0]);
  if (!mergedVersion) return { tags: earlierTags, knownStatuses: earlierStatus };
  const tags = [mergedVersion, ...earlierTags];
  return { tags, knownStatuses: { ...earlierStatus, ...ensureNewestHasRelease(tags, paths) } };
}

function outputDraftTags({ tags, knownStatuses }) {
  const listed = draftTagsInLaggingList();
  const drafts = tags.filter((tag) => (tag in knownStatuses ? knownStatuses[tag] === 'draft' : listed.includes(tag)));
  appendFileSync(process.env.GITHUB_OUTPUT, `tags=${drafts.join(' ')}\n`);
}

function updatePullRequest(lastTag, { versionFile, paths }) {
  const changes = releasingChanges({ after: lastTag, paths });
  const openNumber = openReleasePullRequestIgnoringForks();
  if (changes.length) {
    proposeRelease({ version: nextVersion(lastTag ?? 'v0.0.0', changes), changes, versionFile, openNumber });
    return;
  }
  console.log('no change to release after', lastTag ?? 'the first commit');
  if (openNumber) gh('pr', 'close', openNumber);
}

function release(settings) {
  if (!settings.paths.length) throw new Error('set paths to the files that reach users, or title to check a title');
  if (!isTipOfMain()) {
    console.log('main has moved on; its own run follows');
    return;
  }
  const tagged = tagAndDraftMergedVersion(settings);
  outputDraftTags(tagged);
  updatePullRequest(tagged.tags[0], settings);
}

function reportError({ message }) {
  const text = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::error::${text}`);
  process.exitCode = 1;
}

const isEntryPoint = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isEntryPoint) {
  const { INPUT_TITLE: title, 'INPUT_VERSION-FILE': versionFile, INPUT_PATHS: paths = '' } = process.env;
  try {
    if (title) checkTitle(title);
    else release({ versionFile: versionFile || 'package.json', paths: nonEmptyLines(paths) });
  } catch (error) {
    reportError(error);
  }
}
