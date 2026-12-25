# PR Entity Diff

See which functions, classes and types a pull request adds, changes, removes or renames. The action updates one comment per pull request and workflow job. Entries link to source lines at the analyzed commit.

## Install

Create `.github/workflows/entity-diff.yml` in your repository.

```yaml
name: PR Entity Diff
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, edited]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: pr-entity-diff-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  entity-diff:
    runs-on: ubuntu-24.04
    timeout-minutes: 8
    steps:
      - uses: pycckuu/pr-entity-diff@v1
```

The `v1` tag moves to each new v1 release after its tests pass, so updates arrive without a change in your repository. To choose updates yourself, use a full version such as `v1.1.0`.

Use a GitHub-hosted Linux x64 or arm64 runner with Docker. The action uses the repository's `GITHUB_TOKEN`. It reads files with `contents: read` and writes the comment with `pull-requests: write`. Keep the default token: the action recognizes only comments from `github-actions`, so another token adds a new comment on every run.

Pull requests from forks normally get a read-only token. Their report appears in the job summary, without a comment. GitHub may require approval before running fork workflows.

GitHub's default event policy blocks `pull_request_target` in public repositories. To enable fork comments, use that trigger only where your [GitHub policy permits it](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target). Keep this a dedicated job using trusted workflow steps with only the permissions above. Never check out or run code from the PR in this job. For immutable action pinning, use the full commit SHA shown on the release.

## Example

**Named changes**

`src/inventory.ts`

- Added function `listItems` (line 13)
- Renamed type `Item` → `InventoryItem` (line 5)
- Removed class `LegacyInventory` (line 21 in the previous version)

A change appears under "Formatting and comments" only when every line of code is the same apart from indentation, blank lines and lines that hold only a comment. Indentation counts as code in Python. Other edits, such as wrapping a line, are listed as modified.

## Exclude paths

Add one optional input to the action step.

```yaml
        with:
          exclude: |
            examples/**
            **/*.fixture.ts
```

Patterns match repository-relative, case-sensitive paths. Use `*` for one path segment, `**` across directories and `?` for one character. `*` and `**` skip names that start with a dot. Other allowed characters are letters, digits, spaces and `. _ / @ + -`. Use `?` in place of a bracket or another symbol: `app/?auth?/**` matches `app/(auth)/page.ts`.

The action already filters unsupported extensions, lockfiles, common generated file names, generated directories and Go files with the standard `Code generated ... DO NOT EDIT.` line.

## How it works

The action uses GitHub's REST API to compare the PR head with its merge base. It reads blob data at fixed commits. [sem](https://github.com/Ataraxy-Labs/sem) analyzes the files in a read-only Docker container with no network. The action checks the archive's pinned SHA-256 before extraction and pins the container image by digest. The container receives file text on standard input and has no access to the repository token, the workspace or the runner's Docker socket. GitHub stores the report in the job summary and PR comment.

## Limits

- GitHub returns at most 300 files. The action analyzes up to 80 file inputs, up to 192 KiB per side and 4 MiB of JSON in total. Each run makes up to 120 source API requests. The parser may use 512 MiB of memory and return 64 MiB of output. A run beyond that has no report, and the warning and job summary say so. A report lists up to 160 entries and says how many it left out.
- The action reads regular UTF-8 code files. It filters binary files, symlinks, submodules and generic text chunks. The first release covers C, C++, C#, Dart, Elixir, Go, Java, JavaScript, Kotlin, Lua, PHP, Python, Ruby, Rust, Scala, Swift, TypeScript and Zig.
- Renames follow GitHub's file detection and sem's entity detection. A rename across extensions is analyzed as a removal and an addition. A parser can miss names in incomplete or unsupported syntax.
- If the pull request changes while the action is running, the new push starts its own run. The old run checks the head commit just before it writes the comment. The report names the commit it describes.
- API, download and parser failures produce a warning so other checks can continue.

## Development

Run `node --test` with Node.js 24. On Linux with Docker, `node scripts/smoke.mjs` checks the real download, checksum, container and report.
