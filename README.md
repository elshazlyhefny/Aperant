# Aperant (formerly Auto Claude)

Aperant is the current name of the product formerly called Auto Claude. Some file, directory and image names (`.auto-claude/`, `.auto-claude-allowlist`, `Auto-Claude-*.png`) keep the old name.

**Autonomous multi-agent coding framework that plans, builds, and validates software for you.**

![Aperant Kanban Board](.github/assets/Auto-Claude-Kanban.png)

[![License](https://img.shields.io/badge/license-AGPL--3.0-green?style=flat-square)](./LICENSE)
[![Discord](https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/KCXaPBr4Dj)
[![YouTube](https://img.shields.io/badge/YouTube-Subscribe-FF0000?style=flat-square&logo=youtube&logoColor=white)](https://www.youtube.com/@AndreMikalsen)
[![CI](https://img.shields.io/github/actions/workflow/status/elshazlyhefny/Aperant/ci.yml?branch=zeenha&style=flat-square&label=CI)](https://github.com/elshazlyhefny/Aperant/actions)
[![Mentioned in Awesome Claude Code](https://awesome.re/mentioned-badge-flat.svg)](https://github.com/hesreallyhim/awesome-claude-code)

---

## Install

This fork publishes no public binary releases, so there is nothing to download. Get it from source:

```bash
git clone https://github.com/elshazlyhefny/Aperant.git
cd Aperant
git checkout zeenha
```

Then either:

- **Run from source** - `npm run install:all`, then `npm start`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development setup.
- **Build and install** - run `scripts/zeenha-release.sh`. It tests, builds and installs the Linux AppImage as the running app. Use `scripts/zeenha-release.sh --rollback` to go back to the previous install.

---

## Requirements

- **Claude tasks** use an Anthropic API key or a Claude subscription with the Claude Code CLI (`npm install -g @anthropic-ai/claude-code`).
- **Codex tasks** use a connected ChatGPT account with Codex access or an OpenAI API key. Connect both providers for mixed tasks.
- **Git repository** - Your project must be initialized as a git repo

---

## Quick Start

1. **Install** the app - see [Install](#install)
2. **Open your project** - Select a git repository folder
3. **Connect your accounts** in Settings → Accounts. In agent settings, choose the default task agent. If an API key cannot be saved ("Secure storage unavailable"), see [Secure storage unavailable](guides/usage-and-account-switching.md#secure-storage-unavailable).
4. **Create a task** and select Claude, Codex, or Both. Both starts with Claude writing the specification, planning and reviewing, and Codex coding. Expand **Customize task phases** to change the assignments.
5. **Watch it work** - Agents plan, code, and validate autonomously

---

## Features

| Feature | Description |
|---------|-------------|
| **Autonomous Tasks** | Describe your goal; agents handle planning, implementation, and validation |
| **Parallel Execution** | Run multiple builds simultaneously with up to 12 agent terminals |
| **Isolated Workspaces** | All changes happen in git worktrees - your main branch stays safe |
| **Self-Validating QA** | Built-in quality assurance loop catches issues before you review |
| **AI-Powered Merge** | Automatic conflict resolution when integrating back to main |
| **Memory Layer** | Agents retain insights across sessions for smarter builds |
| **Recurring Schedules** | Run a task on a daily, weekly or interval cadence while the app or the `cli.js serve` daemon is running; see [guides/recurring-tasks.md](guides/recurring-tasks.md) and [running as a daemon](guides/CLI-USAGE.md#running-the-queue-and-schedules-as-a-daemon) |
| **Integrations** | See [Integration capabilities](#integration-capabilities) for AI review, issue import and outcome write-back by provider and edition |
| **Linear Sync** | Sync tasks with Linear for team progress tracking; see [Linear configuration](guides/project-configuration.md#linear) |
| **PR Creation** | Open a pull or merge request from a task; see [Creating pull requests](guides/creating-pull-requests.md) |
| **PR Follow-ups** | Load review feedback on a pull or merge request and send selected items to an agent; see [guides/pr-follow-ups.md](guides/pr-follow-ups.md) |
| **Token Budgets** | Cap how many tokens a task may use, as a project default or per task; see [guides/token-budgets.md](guides/token-budgets.md) |
| **Outcome Webhook** | Post a Slack-compatible message to a webhook URL when a task fails, is ready for review, is blocked or has a PR opened; see [guides/notifications-and-webhooks.md](guides/notifications-and-webhooks.md) |
| **Cross-Platform** | Native desktop apps for Windows, macOS, and Linux |
| **Controlled Updates** | In-app updates are disabled. An update is a deliberate pull of the `zeenha` branch plus a rebuild with `scripts/zeenha-release.sh`; `--rollback` restores the previous install |

---

## Integration capabilities

This table covers AI review, issue import and outcome write-back. For separate workflows, see [Creating pull requests](guides/creating-pull-requests.md) and [PR follow-ups](guides/pr-follow-ups.md). For setup, see [Project configuration](guides/project-configuration.md) and [Issue write-back](guides/issue-writeback.md).

<!-- INTEGRATION_CAPABILITIES_START -->

| Provider / edition | AI PR/MR review | Issue / work-item import | Desktop outcome write-back | Headless run/serve outcome write-back | Optional move on `review_ready` | Setup / limits |
| --- | --- | --- | --- | --- | --- | --- |
| GitHub (github.com) | Desktop | Desktop | Comment | Comment | None | [Project setup](guides/project-configuration.md#github) · [Write-back](guides/issue-writeback.md#turn-it-on) |
| GitLab (GitLab.com or a configured self-managed instance) | Desktop | Desktop | Note | Note | None | [Project setup](guides/project-configuration.md#gitlab) · [Write-back](guides/issue-writeback.md#turn-it-on) |
| Linear | Unsupported | Desktop | Comment | Comment | State — Desktop, Headless run/serve | [Project setup](guides/project-configuration.md#linear) · [Write-back](guides/issue-writeback.md#turn-it-on) |
| Jira (Cloud only) | Unsupported | Desktop | Comment | Comment | Status — Desktop, Headless run/serve | [Project setup](guides/project-configuration.md#jira) · [Write-back](guides/issue-writeback.md#turn-it-on) |
| Bitbucket Cloud | Desktop | Unsupported | Unsupported | Unsupported | None | [Project setup](guides/project-configuration.md#bitbucket) · [AI review](guides/project-configuration.md#ai-review) |
| Bitbucket Server | Unsupported | Unsupported | Unsupported | Unsupported | None | [Edition limits](guides/project-configuration.md#bitbucket) |
| Bitbucket Data Center | Unsupported | Unsupported | Unsupported | Unsupported | None | [Edition limits](guides/project-configuration.md#bitbucket) |
| Azure DevOps Services | Desktop | Unsupported | Unsupported | Unsupported | None | [Project setup](guides/project-configuration.md#azure-devops) · [AI review](guides/project-configuration.md#azure-devops-ai-review) |
| Azure Boards (Services) | Unsupported | Desktop | Comment | Comment | State — Desktop, Headless run/serve | [Project setup](guides/project-configuration.md#azure-devops) · [Import](guides/project-configuration.md#import-work-items-from-azure-boards) · [Write-back](guides/issue-writeback.md#turn-it-on) |
| Azure DevOps Server | Unsupported | Unsupported | Unsupported | Unsupported | None | [Edition limits](guides/project-configuration.md#azure-devops) |

**Legend:** Desktop means the desktop app only. Unsupported means the feature is not available on the listed edition or surface.
Outcome write-back is opt-in and targets the imported issue or work item, not the PR/MR. Headless `run`/`serve` uses existing import metadata; it does not import issues.
Status/state moves are optional and only available on the surfaces listed.

<!-- INTEGRATION_CAPABILITIES_END -->

**Contributors:** [integration-capabilities.json](guides/integration-capabilities.json) is the source of truth for both indexes. After editing it, run `node scripts/update-integration-capabilities.mjs --write` from the repo root. Update the capability test fixtures when verified support changes.

---

## Interface

### Kanban Board
Visual task management from planning through completion. Create tasks and monitor agent progress in real-time.

### Agent Terminals
AI-powered terminals with one-click task context injection. Spawn multiple agents for parallel work.

![Agent Terminals](.github/assets/Auto-Claude-Agents-terminals.png)

### Roadmap
AI-assisted feature planning with competitor analysis and audience targeting.

![Roadmap](.github/assets/Auto-Claude-roadmap.png)

### Additional Features
- **Insights** - Chat interface for exploring your codebase. You can attach images (paste, drop or screenshot) and send them to vision-capable models; see [Attaching images](apps/desktop/src/main/insights/README.md#attaching-images)
- **Ideation** - Discover improvements, performance issues, and vulnerabilities
- **Changelog** - Generate release notes from completed tasks

---

## Project Structure

```
Aperant/
├── apps/
│   └── desktop/     # Electron desktop application (TypeScript AI agent layer + UI)
├── guides/          # Additional documentation
└── scripts/         # Build utilities
```

---

## Development

Want to build from source or contribute? See [CONTRIBUTING.md](CONTRIBUTING.md) for complete development setup instructions.

For Linux-specific builds (Flatpak, AppImage), see [guides/linux.md](guides/linux.md).

To run a task from a command line or CI without the app, see [guides/CLI-USAGE.md](guides/CLI-USAGE.md#running-a-task-headlessly).

---

## Security

Aperant runs AI agents that execute shell commands and edit files. What it enforces:

1. **Command denylist** - Some commands are always blocked: shutdown and reboot, disk formatting and `dd`, privilege escalation (`sudo`, `su`, `doas`, `chown`), firewall tools, `nmap`, `systemctl` and `service`, `crontab`, `mount` and `umount`, and user and group account management.
2. **Per-command validators** - Extra checks run for `rm`, `chmod`, `git`, process killing (`pkill`, `kill`, `killall`), shell `-c` (`bash`, `sh`, `zsh`), and database clients (`psql`, `mysql`, `mysqladmin`, `redis-cli`, `mongosh`, `dropdb`, `dropuser`).
3. **Path containment for file tools** - The Read, Write, Edit, Glob and Grep tools are limited to allowed paths.
4. **Git worktree isolation** - Code changes are made in a separate worktree, so your main branch stays untouched until you merge.

What it does **not** enforce:

- Unless you turn on the OS-level Bash sandbox, Bash commands are not isolated. See the sandbox modes below.
- Every command not on the denylist is allowed by default.
- Bash commands run in the task working directory with your user's permissions. They can reach outside the project unless a validator blocks them.
- The validators are a guardrail, not a sandbox. A script the agent writes and then runs, or an interpreter one-liner, is not inspected.

Only run agents on repositories and machines where that is acceptable.

The OS-level Bash sandbox is opt-in per project and is off by default. Pick a mode in the project settings:

| Mode | Platforms | What it does |
|---|---|---|
| `off` | All | Commands run with your full rights. |
| `home-hidden` | Linux (bubblewrap), macOS (`sandbox-exec`) | Hides your home directory. |
| `home-hidden-no-network` | Linux, macOS | Hides your home directory and also blocks the network. |
| `restricted-rights` | Windows only | Restricted token plus Job object: drops admin rights and privileges and kills leftover child processes. It does **not** hide your home folder and does **not** block the network. Commands still run as you. |

If you pick a mode the platform does not support, every agent shell command fails and the settings page shows "Mode not supported here". The home-hidden modes are refused on Windows, and `restricted-rights` is refused on Linux and macOS. For the Windows details, see [Testing the Bash sandbox](guides/windows-development.md#testing-the-bash-sandbox).

The `.auto-claude-allowlist` file is still read, but it no longer affects allow or deny decisions.

---

## Available Scripts

| Command | Description |
|---------|-------------|
| `npm run install:all` | Install all dependencies |
| `npm start` | Build and run the desktop app |
| `npm run dev` | Run in development mode with hot reload |
| `npm run package` | Package for current platform |
| `npm run package:mac` | Package for macOS |
| `npm run package:win` | Package for Windows |
| `npm run package:linux` | Package for Linux |
| `npm run package:flatpak` | Package as Flatpak (see [guides/linux.md](guides/linux.md)) |
| `npm run lint` | Run linter |
| `npm test` | Run frontend tests |

---

## Contributing

We welcome contributions! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for:
- Development setup instructions
- Code style guidelines
- Testing requirements
- Pull request process

---

## Community

- **Discord** - [Join our community](https://discord.gg/KCXaPBr4Dj)
- **Issues** - [Report bugs or request features](https://github.com/elshazlyhefny/Aperant/issues)

---

## License

**AGPL-3.0** - GNU Affero General Public License v3.0

Aperant is free to use. If you modify and distribute it, or run it as a service, your code must also be open source under AGPL-3.0.

Commercial licensing available for closed-source use cases.
