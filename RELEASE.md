# Release Process

> **The upstream release process below does not apply to this fork.** In this fork `zeenha` is the trunk, and releases go through `scripts/zeenha-release.sh`, which only a human runs:
>
> - `scripts/zeenha-release.sh`: test, build, push, install the next `zeenha.N`
> - `scripts/zeenha-release.sh --no-install`: same, but stop before replacing the installed app
> - `scripts/zeenha-release.sh --install <AppImage>`: install a build that already exists
> - `scripts/zeenha-release.sh --rollback`: swap back to the previous install
>
> `APERANT_INSTALL_DIR` overrides the install directory (default `~/Applications/aperant-zeenha`).

<!-- zeenha fork: rehearse manual installs without changing a real install or publishing a release. -->
## Fork only: Desktop artifact smoke checks

### Linux x64: install, upgrade, and roll back

Run this rehearsal by hand on a **fresh, non-root, disposable Linux x64 VM or account** with its own display session. Do not use your everyday account, mount your real home or profile, or forward credential agents. Use trusted local Git refs in a checkout that includes the smoke scripts. Environment overrides are not a security boundary. No provider sign-in, Ollama service, or model download is needed.

- Put Node.js **24**, npm, Git, Bash, and tar on `PATH`. Install native build tools (Python 3, `make`, a C/C++ compiler, and `pkg-config`) and Electron desktop libraries (GTK 3, NSS, ALSA, and X11 libraries). Use a working X11 display or install Xvfb and `xauth` for the examples below.
- Allow access to public dependency and build-tool downloads and leave room in `/tmp` for two independent builds. If the packaged app cannot run with the available display or sandbox policy, use a compatible disposable runner or report **not run**. Do not weaken the developer host’s sandbox or AppArmor policy.

From the checkout root, build both versions from the same committed source (the desktop version must end in `.zeenha.N`):

```bash
xvfb-run --auto-servernum node scripts/smoke-desktop-linux.mjs --run --baseline-ref HEAD
```

The runner exports `HEAD` twice, installs dependencies separately with `npm ci`, and bumps `zeenha.N` only in the generated candidate’s desktop manifest after dependency installation. This checks swapping, not migration compatibility.

To test two distinct revisions, replace `local-baseline` and `local-candidate` with trusted refs already present locally. The candidate must have a higher valid desktop version, or get one from `--candidate-version`:

```bash
xvfb-run --auto-servernum node scripts/smoke-desktop-linux.mjs --run --baseline-ref local-baseline --candidate-ref local-candidate --keep-diagnostics
```

Both builds use `--publish never`. With its own temporary `APERANT_INSTALL_DIR`, the smoke runner invokes `scripts/zeenha-release.sh` only as `--install <A.AppImage>`, `--install <B.AppImage>`, and `--rollback`, in that order. It launches and closes the **installed, extracted `aperant` binary** after each step. Do not substitute the release script’s default mode or `--no-install`: **`--no-install` still pushes**.

A pass requires correct `.previous` bookkeeping and real packaged launches reporting versions **A → B → A** via IPC on Linux x64. All three launches must use one disposable profile and preserve the fixture Git repo’s HEAD and marker, project ID, canonical path, and branch setting, and the app settings saved by the first launch. The packaged terminal must read the fixture marker, and the local libSQL query must return a zero project memory count with `memory.db` in that profile and still present at the next launch.

Stage records go to stdout and to `/tmp/aperant-smoke-*/logs/stages.jsonl` during the run. They include the source commits, expected versions, AppImage names and SHA-256 hashes, and observed launch results. Look for the JSON record `{"stage":"rehearsal","status":"passed"}` and exit code zero; a failure exits nonzero. The runner closes its own processes and removes the temporary builds, install, fixture, profile, and logs. `--keep-diagnostics` retains only a sanitized `/tmp/aperant-smoke-report-*/report.json`; the runner prints the exact path. If cleanup fails or process exit cannot be confirmed, retire the disposable runner rather than reusing its paths.

### Windows and macOS: advisory native launch checks

In the fork’s GitHub **Actions**, select **Desktop Artifact Smoke** → **Run workflow**. Choose a trusted ref that includes the workflow and smoke scripts, then select `all` or one target:

| Target | Built artifact | Native runner |
| --- | --- | --- |
| `windows-x64` | Windows x64 ZIP | `windows-latest` |
| `macos-arm64` | macOS arm64 DMG | `macos-15` |
| `macos-x64` | macOS x64 DMG | `macos-15-intel` |

Read the workflow run’s **Summary** for one row per target with artifact name (or `not-produced`), source and expected version, observed version and architecture when available, and stage or reason. **pass** means the packaged app launched and passed the fixture Git, terminal, and local database checks. **fail** means an attempted check failed. **not run** means the target was unselected, no compatible runner was available, or the run ended without completed evidence. The workflow uploads result records, not packages.

Running from an extracted ZIP is not an NSIS installation test. Launching the app copied from a DMG does not validate distribution signing, notarization, or Gatekeeper. These checks do not publish binaries, add a CI or release gate, or enable in-app updates. Even a successful Linux rollback applies only to the tested builds and disposable state; it is not a general rollback or migration guarantee.

<!-- zeenha fork: one commit for the dry run and the release, and a tested way back. -->
## Fork only: Beta release

The **Beta Release** workflow builds one commit of `zeenha`, chosen by its full SHA. It never builds `develop`, which is a frozen copy of upstream.

1. Pick a commit on `zeenha` whose CI passed, and copy its full SHA.
2. Run the workflow from the `zeenha` branch with that `commit`, a `version` and `dry_run` on. Nothing is tagged or published. It builds **Linux only** unless you turn on `include_windows` or `include_macos`.
3. Read the results. The **Rehearse upgrade and rollback (Linux)** job must pass.
4. To publish, run it again with the **same** `commit`, `version` and platforms, and `dry_run` off. The run title shows them, so compare the two.

| Check | What it refuses |
| --- | --- |
| Commit | A branch name, a short SHA, a commit that is not on `zeenha`, or one older than `upgrade_from` |
| Version | Anything not higher than the version at that commit and at `upgrade_from`, or already tagged |
| Branch | Publishing from any branch except `zeenha` |
| Windows | Publishing with `include_windows` on but without the Azure signing settings, or Windows files in a release with it off |
| macOS | Nothing: `include_macos` is off by default, and the rule below is yours to keep |

The tag is pushed only after every required build and the rehearsal pass.

**Versions.** The installed `2.8.0-beta.6.zeenha.78` is higher than `2.8.0-beta.6` and lower than `2.8.0-beta.7`, so the first release must be `2.8.0-beta.7` or higher. `scripts/zeenha-release.sh` counts up from the version in `apps/desktop/package.json`. After publishing `2.8.0-beta.7`, set that to `2.8.0-beta.7.zeenha.0`, or the next local build (`2.8.0-beta.6.zeenha.79`) will be lower than the release.

**The first release is Linux only.** Only the AppImage has a tested upgrade and rollback; the deb and Flatpak packages are built and checked, not upgraded. Windows waits for an Azure signing account.

**macOS is not approved.** Do not publish with `include_macos` on until someone has installed a DMG from a dry run with `include_macos` on a real Mac, opened it, run a task and confirmed the result. An automated build or launch check is not enough.

**Automatic updates stay off** (`UPDATES_DISABLED`). Nobody receives a release unless they download it.

### What the rehearsal proves

On a disposable runner it builds `upgrade_from` (`zeenha.78` by default) and the release commit, installs the first, upgrades to the second and rolls back. All three launches share one made-up profile. A project with its settings, seven app settings and the memory database file must survive each step.

It uses no real data. It does not cover signed-in accounts, encrypted keys, saved memories, existing tasks or a running agent. Check those by hand on the first real upgrade, below.

### First real upgrade and rollback (Linux, human only)

Before the upgrade:

1. Wait until no task is running, then close the app.
2. Copy the data folder: `cp -a ~/.config/aperant ~/aperant-data-before-upgrade`. It holds sign-in data, so keep it private.
3. Copy the current AppImage out of `apps/desktop/dist`. The release script keeps only the newest two builds.
4. Commit or back up each project's `.auto-claude` folder if its tasks matter. It is outside the data folder.

Upgrade with `scripts/zeenha-release.sh --install <AppImage>`, then check:

- the version, the project list, and one project's settings
- both accounts are still signed in, and the app settings are unchanged
- the memory page lists the old memories
- existing tasks show their old status, and one small new task runs to the end

Roll back if any of these fail:

1. Close the app and run `scripts/zeenha-release.sh --rollback`. This swaps the program only and leaves the data as it is.
2. Open the app and repeat the checks.
3. Only if the data is wrong, close the app and restore the copy. Keep the damaged folder for diagnosis:

   ```bash
   mv ~/.config/aperant ~/aperant-data-after-failed-upgrade
   cp -a ~/aperant-data-before-upgrade ~/.config/aperant
   ```

   This loses app data written since the upgrade.

Do not install a second build until the first is confirmed: the script keeps one previous install, so a second install replaces `zeenha.78`. If that happened, install the AppImage you copied.

If a published release is bad, mark it as such on GitHub and delete its files, but keep the tag. Fix the problem on `zeenha` and publish a higher version. Never reuse a version number.

## Upstream release process

This document describes how releases are created for Auto Claude.

## Overview

Auto Claude uses an automated release pipeline that ensures releases are only published after all builds succeed. This prevents version mismatches between documentation and actual releases.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           RELEASE FLOW                                       │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   develop branch                    main branch                              │
│   ──────────────                    ───────────                              │
│        │                                 │                                   │
│        │  1. bump-version.js             │                                   │
│        │     (creates commit)            │                                   │
│        │                                 │                                   │
│        ▼                                 │                                   │
│   ┌─────────┐                           │                                   │
│   │ v2.8.0  │  2. Create PR             │                                   │
│   │ commit  │ ────────────────────►     │                                   │
│   └─────────┘                           │                                   │
│                                          │                                   │
│                           3. Merge PR    ▼                                   │
│                                    ┌──────────┐                              │
│                                    │ v2.8.0   │                              │
│                                    │ on main  │                              │
│                                    └────┬─────┘                              │
│                                         │                                    │
│                     ┌───────────────────┴───────────────────┐               │
│                     │     GitHub Actions (automatic)         │               │
│                     ├───────────────────────────────────────┤               │
│                     │ 4. prepare-release.yml                 │               │
│                     │    - Detects version > latest tag      │               │
│                     │    - Creates tag v2.8.0                │               │
│                     │                                        │               │
│                     │ 5. release.yml (triggered by tag)      │               │
│                     │    - Builds macOS (Intel + ARM)        │               │
│                     │    - Builds Windows                    │               │
│                     │    - Builds Linux                      │               │
│                     │    - Generates changelog               │               │
│                     │    - Creates GitHub release            │               │
│                     │    - Updates README                    │               │
│                     └───────────────────────────────────────┘               │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
```

## For Maintainers: Creating a Release

### Step 1: Bump the Version

On your development branch (typically `develop` or a feature branch):

```bash
# Navigate to project root
cd /path/to/auto-claude

# Bump version (choose one)
node scripts/bump-version.js patch   # 2.7.1 -> 2.7.2 (bug fixes)
node scripts/bump-version.js minor   # 2.7.1 -> 2.8.0 (new features)
node scripts/bump-version.js major   # 2.7.1 -> 3.0.0 (breaking changes)
node scripts/bump-version.js 2.8.0   # Set specific version
```

This will:
- Update `apps/desktop/package.json`
- Update `package.json` (root)
- Check if `CHANGELOG.md` has an entry for the new version (warns if missing)
- Create a commit with message `chore: bump version to X.Y.Z`

### Step 2: Update CHANGELOG.md (REQUIRED)

**IMPORTANT: The release will fail if CHANGELOG.md doesn't have an entry for the new version.**

Add release notes to `CHANGELOG.md` at the top of the file:

```markdown
## 2.8.0 - Your Release Title

### ✨ New Features
- Feature description

### 🛠️ Improvements
- Improvement description

### 🐛 Bug Fixes
- Fix description

---
```

Then amend the version bump commit:

```bash
git add CHANGELOG.md
git commit --amend --no-edit
```

### Step 3: Push and Create PR

```bash
# Push your branch
git push origin your-branch

# Create PR to main (via GitHub UI or gh CLI)
gh pr create --base main --title "Release v2.8.0"
```

### Step 4: Merge to Main

Once the PR is approved and merged to `main`, GitHub Actions will automatically:

1. **Detect the version bump** (`prepare-release.yml`)
2. **Validate CHANGELOG.md** has an entry for the new version (FAILS if missing)
3. **Extract release notes** from CHANGELOG.md
4. **Create a git tag** (e.g., `v2.8.0`)
5. **Trigger the release workflow** (`release.yml`)
6. **Build binaries** for all platforms:
   - macOS Intel (x64) - code signed & notarized
   - macOS Apple Silicon (arm64) - code signed & notarized
   - Windows (NSIS installer) - code signed
   - Linux (AppImage + .deb)
7. **Scan binaries** with VirusTotal
8. **Create GitHub release** with release notes from CHANGELOG.md
9. **Update README** with new version badge and download links

### Step 5: Verify

After merging, check:
- [GitHub Actions](https://github.com/AndyMik90/Auto-Claude/actions) - ensure all workflows pass
- [Releases](https://github.com/AndyMik90/Auto-Claude/releases) - verify release was created
- [README](https://github.com/AndyMik90/Auto-Claude#download) - confirm version updated

## Version Numbering

We follow [Semantic Versioning](https://semver.org/):

- **MAJOR** (X.0.0): Breaking changes, incompatible API changes
- **MINOR** (0.X.0): New features, backwards compatible
- **PATCH** (0.0.X): Bug fixes, backwards compatible

## Changelog Management

Release notes are managed in `CHANGELOG.md` and used for GitHub releases.

### Changelog Format

Each version entry in `CHANGELOG.md` should follow this format:

```markdown
## X.Y.Z - Release Title

### ✨ New Features
- Feature description with context

### 🛠️ Improvements
- Improvement description

### 🐛 Bug Fixes
- Fix description

---
```

### Changelog Validation

The release workflow **validates** that `CHANGELOG.md` has an entry for the version being released:

- If the entry is **missing**, the release is **blocked** with a clear error message
- If the entry **exists**, its content is used for the GitHub release notes

### Writing Good Release Notes

- **Be specific**: Instead of "Fixed bug", write "Fixed crash when opening large files"
- **Group by impact**: Features first, then improvements, then fixes
- **Credit contributors**: Mention contributors for significant changes
- **Link issues**: Reference GitHub issues where relevant (e.g., "Fixes #123")

## Workflows

| Workflow | Trigger | Purpose |
|----------|---------|---------|
| `prepare-release.yml` | Push to `main` | Detects version bump, **validates CHANGELOG.md**, creates tag |
| `release.yml` | Tag `v*` pushed | Builds binaries, extracts changelog, creates release |
| `update-readme` (in release.yml) | After release | Updates README with new version |

## Troubleshooting

### Release didn't trigger after merge

1. Check if version in `package.json` is greater than latest tag:
   ```bash
   git tag -l 'v*' --sort=-version:refname | head -1
   cat apps/desktop/package.json | grep version
   ```

2. Ensure the merge commit touched `package.json`:
   ```bash
   git diff HEAD~1 --name-only | grep package.json
   ```

### Release blocked: Missing changelog entry

If you see "CHANGELOG VALIDATION FAILED" in the workflow:

1. The `prepare-release.yml` workflow validated that `CHANGELOG.md` doesn't have an entry for the new version
2. **Fix**: Add an entry to `CHANGELOG.md` with the format `## X.Y.Z - Title`
3. Commit and push the changelog update
4. The workflow will automatically retry when the changes are pushed to `main`

```bash
# Add changelog entry, then:
git add CHANGELOG.md
git commit -m "docs: add changelog for vX.Y.Z"
git push origin main
```

### Windows signing preflight failed

Check the `signing-preflight` job log. It lists the names of missing or blank settings, not their values. Set the listed secrets and repository variable in GitHub under **Settings → Secrets and variables → Actions**, then rerun the workflow. See [Windows code signing](#windows-code-signing) for the required settings.

### Build failed after tag was created

- The release won't be published if builds fail
- Fix the issue and create a new patch version
- Don't reuse failed version numbers

### README shows wrong version

- README is only updated after successful release
- If release failed, README keeps the previous version (this is intentional)
- Once you successfully release, README will update automatically

## Manual Release (Emergency Only)

In rare cases where you need to bypass the automated flow:

```bash
# Create tag manually (NOT RECOMMENDED)
git tag -a v2.8.0 -m "Release v2.8.0"
git push origin v2.8.0

# This will trigger release.yml directly
```

**Warning:** Only do this if you're certain the version in package.json matches the tag.

## Security

- All macOS binaries are code signed with Apple Developer certificate
- All macOS binaries are notarized by Apple
- Official stable releases (tag pushes) and beta releases (non-dry-run) refuse to publish unless every Windows installer has a valid, timestamped Authenticode signature from the configured publisher.
- All binaries are scanned with VirusTotal
- SHA256 checksums are generated for all artifacts

### Windows code signing

Set these GitHub Actions secrets:

- `AZURE_CLIENT_ID`
- `AZURE_TENANT_ID`
- `AZURE_SUBSCRIPTION_ID`
- `AZURE_SIGNING_ACCOUNT`
- `AZURE_CERTIFICATE_PROFILE`

Set the repository variable `WINDOWS_SIGNING_PUBLISHER` to the signer certificate's common name (CN).

If any setting is missing or blank, `signing-preflight` stops an official run before any build starts and, for beta, before the tag is created.

When signing is configured, `build-windows` verifies the signature, publisher, and timestamp on every `.exe` it uploads. It records the results and SHA-256 hashes in `windows-signature-attestation.json`. Before publishing, `create-release` recalculates the SHA-256 hash of each Windows installer and requires it to match the signed attestation for the configured publisher.

Manual runs of `release.yml` (`workflow_dispatch`) and beta runs with `dry_run` enabled are build-only. If signing settings are missing, these runs produce unsigned Windows installers and emit a warning. These runs do not publish a release, and the unsigned artifacts cannot pass the official release gate.

The `windows-signing-gate.yml` workflow tests signing failures without publishing a release.
