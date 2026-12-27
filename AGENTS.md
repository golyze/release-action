# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

[README.md](README.md) says what the action does. `release.mjs` is all of its code, and `action.yaml` declares it.

- Run the tests with `node --test`. They run the action on local repositories, with a stand-in for `gh`. One test uses the `gh` of the machine, with a stand-in for GitHub. The job `reads` in CI runs the calls that only read on GitHub itself.
- The action holds a token that can write to a repository. It uses `git`, `gh`, `npm` and Node.js itself, and no package.
- `golyze/golyze` and `golyze/golyze-vscode` use the action. Add an input only when one of them needs it.
- `uses:` lines stay on version tags, and `.github/workflows/actions.lock` pins them to commits. After adding or changing a `uses:` line, run `gh actions-lock` and commit the updated lockfile.

## Releases

An administrator creates a release on GitHub with a new tag, such as `v1.2.3`, on a commit of `main` whose CI passed. Neither can be changed afterwards. A repository that uses the action gets it with a pull request that changes the version in its `uses:` line and its `actions.lock`.

## Commits and PRs

Use Conventional Commits, also for the title of a PR, which becomes the commit on `main`. All committed artifacts are written in English.

Take a change as far as an open PR without asking first. Merging it is up to an administrator.
