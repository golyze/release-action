# golyze/release-action

A GitHub Action that keeps a release pull request, and tags and drafts the release that it merged. Building and publishing the release stay in the workflows of the repository that uses it.

It is made for the repositories of the [golyze](https://github.com/golyze) organization only. It can change without notice, and gets no support for other uses.

## Usage

Run it after CI has passed on `main`, on the commit that passed, with the full history and the token of an App that can write contents and pull requests:

```yaml
- id: app
  uses: actions/create-github-app-token@v3.5.0
  with:
    client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}
    permission-contents: write
    permission-pull-requests: write
- uses: actions/checkout@v6.0.2
  with:
    ref: ${{ github.event.workflow_run.head_sha }}
    fetch-depth: 0
    token: ${{ steps.app.outputs.token }}
    persist-credentials: true
- run: |
    git config user.name "$NAME"
    git config user.email "$EMAIL"
- id: release
  uses: golyze/release-action@vX.Y.Z
  env:
    GH_TOKEN: ${{ steps.app.outputs.token }}
  with:
    paths: |
      src
      package.json
```

| Input | Meaning |
|---|---|
| `version-file` | `package.json` (default), whose lockfile is updated too, or a file that holds only the version, such as `VERSION` |
| `paths` | The files that reach users, as one [git pathspec](https://git-scm.com/docs/gitglossary#Documentation/gitglossary.txt-aiddefpathspecapathspec) a line |
| `title` | When set, the action only checks this title of a pull request |

The output `tags` has the tags whose release is still a draft, separated by spaces, the newest first. It is set even when updating the pull request fails afterwards.

## What it does

- **Release pull request**: it comes from the branch `release/next`, raises the version and lists the changes since the last tag. A commit counts when it changed `paths` and is a `feat`, `fix`, `perf` or `revert`, or a breaking change. When a check of the pull request failed and `main` has moved on since, the branch is pushed again from the new `main`, so that a fix there reaches it. The pull request is closed when nothing is left to release.
- **Version**: `0.0.x` is for trying the release itself, so it only goes up by a patch until a maintainer sets another version by hand. From `0.1.0`, a `feat` or a breaking change raises the minor version, and other changes the patch. After `1.0.0` it stops with an error, because the rule is not decided.
- **Tag and draft**: when the version file has a newer version than the last tag, that commit gets the tag, and a draft release with generated notes. A maintainer can set the version by hand to the next patch, minor or major version; any other newer version is an error, because a tag cannot be taken back.
- **Repeating**: the version file and the tags are the only state, so each run makes up for one that failed. A run on a commit that is no longer the tip of `main` does nothing, because the newer commit has a run of its own.

A commit message follows [Conventional Commits](https://www.conventionalcommits.org). `!` or a `BREAKING CHANGE:` footer marks a breaking change.
