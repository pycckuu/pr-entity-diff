# PR Entity Diff

See what a pull request changes: which functions, classes and types, which signatures, and which unchanged code uses them. The action updates one comment per pull request and workflow job. Every entry links to its source line at the analyzed commit.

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

The `v1` tag moves to each new v1 release after its tests pass, so updates arrive without a change in your repository. To choose updates yourself, use a full version such as `v1.2.0`.

Use a GitHub-hosted Linux x64 or arm64 runner with Docker. The action uses the repository's `GITHUB_TOKEN`. It reads files with `contents: read` and writes the comment with `pull-requests: write`. Keep the default token: the action recognizes only comments from `github-actions`, so another token adds a new comment on every run.

Pull requests from forks normally get a read-only token. Their report appears in the job summary, without a comment. GitHub may require approval before running fork workflows.

GitHub's default event policy blocks `pull_request_target` in public repositories. To enable fork comments, use that trigger only where your [GitHub policy permits it](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target). Keep this a dedicated job using trusted workflow steps with only the permissions above. Never check out or run code from the PR in this job. For immutable action pinning, use the full commit SHA shown on the release.

## Example

> 44 changes in code · 68 in tests
>
> 6 other code files and 21 other test files depend on this pull request.
>
> **Check these**
>
> - Removed: `old_rate` L4 in `lib.py`
>   - Unchanged code used it: `total` L3 in `shop.py`
> - `Lab.commit_policy` L3457 in `lab.py` (before)
>   ```diff
>   - def commit_policy(self, names, floor=CLIP_MIN)
>   + def commit_policy(self, names, floor=None)
>   ```
>   - Used by unchanged code: `integrate` L3077, `integrate_batched` L3384
>
> **Code**
>
> `lab.py`
>
> - Modified `Lab.check_expressions` L2645 +9 −0
> - Added `Reads` L79 with 5 methods +69 −0

The formatting changes and the tests follow in closed blocks.

## Choose a view

```yaml
        with:
          view: full
```

| Section | `short` | `standard` (default) | `full` | What it lists |
| --- | --- | --- | --- | --- |
| `signatures` | yes | yes | yes | Changed signatures, and removed code that unchanged code used |
| `callers` | | | yes | Unchanged code that uses each modified entity |
| `code` | | yes | yes | Changes outside tests, by file |
| `complexity` | | | yes | New code with a cyclomatic complexity over 10 |
| `affected-tests` | | | yes | Other test files that depend on the pull request |
| `tests` | | closed | open | Changes in tests, by file |

`view: list` gives the plain list of version 1.1. To make your own set, use `sections` in place of `view`:

```yaml
        with:
          sections: signatures, tests
```

When there is nothing to list, the action creates no comment. It still updates a comment that exists. Set `empty-comment: true` to always get one.

A file counts as a test by its path: a directory such as `tests` or `__tests__`, or a name such as `test_api.py`, `api_test.go` or `api.spec.ts`.

A change appears under "Formatting and comments" only when every line of code is the same apart from indentation, blank lines and lines that hold only a comment. Indentation counts as code in Python. Other edits, such as wrapping a line, are listed as modified.

## Exclude paths

Files that match these patterns stay out of every section.

```yaml
        with:
          exclude: |
            examples/**
            **/*.fixture.ts
```

Patterns match repository-relative, case-sensitive paths. Use `*` for one path segment, `**` across directories and `?` for one character. `*` and `**` skip names that start with a dot. Other allowed characters are letters, digits, spaces and `. _ / @ + -`. Use `?` in place of a bracket or another symbol: `app/?auth?/**` matches `app/(auth)/page.ts`.

The action already filters unsupported extensions, lockfiles, common generated file names, generated directories and Go files with the standard `Code generated ... DO NOT EDIT.` line.

## How it works

The action uses GitHub's REST API to compare the PR head with its merge base. It reads blob data at fixed commits. [sem](https://github.com/Ataraxy-Labs/sem) analyzes the files in a read-only Docker container with no network. The action checks the archive's pinned SHA-256 before extraction and pins the container image by digest. The container receives file text on standard input and has no access to the repository token, the workspace or the runner's Docker socket.

Signatures, callers, complexity and affected tests need the whole repository. For them, the action also fetches the merge base and the head commit with `git`, and a second container without network or token reads them. The token goes only to that one `git fetch`. No code from the pull request runs. `view: list` and a set with only `code` and `tests` skip this step.

GitHub stores the report in the job summary and PR comment.

## Limits

- GitHub returns at most 300 files. The action analyzes up to 80 file inputs, up to 192 KiB per side and 4 MiB of JSON in total. Each run makes up to 120 source API requests. The parser may use 512 MiB of memory and return 64 MiB of output. A run beyond that has no report, and the warning and job summary say so. A report lists up to 160 entries in each section, or 160 in total with `view: list`, and says how many it left out.
- The action reads regular UTF-8 code files. It filters binary files, symlinks, submodules and generic text chunks. The first release covers C, C++, C#, Dart, Elixir, Go, Java, JavaScript, Kotlin, Lua, PHP, Python, Ruby, Rust, Scala, Swift, TypeScript and Zig.
- Signatures, callers, complexity and affected tests come from static analysis. Dynamic calls, reflection and unusual imports can be missing, so an empty list is not proof that nothing uses the code. Two classes with the same name can be confused. For overloaded functions the action lists no users, but an inherited overload can have a wrong one. Unit tests inside Rust source files can appear as code that uses an entity.
- A change after the first 240 characters of a signature is not detected. For some signatures on several lines, such as Go methods, only the first line is compared. The number of files that depend on the pull request also covers excluded files.
- This analysis has 3 minutes and 4 GiB of memory, for up to 480 MiB of files. It takes seconds in most repositories. In a very large one it can fail, and the comment then says so and lists the other changes.
- Renames follow GitHub's file detection and sem's entity detection. A rename across extensions is analyzed as a removal and an addition. A parser can miss names in incomplete or unsupported syntax.
- If the pull request changes while the action is running, the new push starts its own run. The old run checks the head commit just before it writes the comment. The report names the commit it describes.
- API, download and parser failures produce a warning so other checks can continue.

## Development

Run `node --test` with Node.js 24. On Linux with Docker, `node scripts/smoke.mjs` checks the real download, checksum, container and report.
