<p align="center"><img src="icon.svg" width="96" alt=""></p>

<h1 align="center">ClickUp issues for T3 Code</h1>

<p align="center">Your ClickUp tasks in T3 Code, next to Linear and Jira.<br>
<sub>An unofficial mod for T3 Code nightly. Tested on Windows; macOS and Linux untested. No build, no fork.</sub></p>

<p align="center"><img src="docs/issues.png" alt="T3 Code's Issues page listing ClickUp tasks with their status, author, tags and assignees"></p>

## Install

1. Clone it somewhere it can stay:
   ```
   git clone https://github.com/yoelrosenthal/clickup-issues-mod ~/.t3/mods/clickup-issues
   ```
2. **Windows:** double-click `clickup-mod.cmd`. **macOS/Linux:** run `sh clickup-mod.sh`.
   If T3 Code is open, it waits for you to quit, then restarts it.
3. In T3 Code, go to **Settings > Source control & issues > ClickUp**, paste a ClickUp API token
   (ClickUp: **Settings > Apps**), and pick lists for each project.

> [!IMPORTANT]
> **Every T3 Code update removes the mod.** Install it again after each update: double-click
> `clickup-mod.cmd` (or run `sh clickup-mod.sh`). Your token and lists are kept.
>
> To have it done for you, run `clickup-mod schedule` once (`.cmd` on Windows, `sh … .sh`
> elsewhere). Every hour it runs `git pull` in the mod folder to get the latest version from this
> repo, then reinstalls if T3 Code is closed. On Windows, if an update took it out while T3 Code
> is open, you get a notification, and the mod goes back in the next time you quit T3 Code. It
> never closes T3 Code for you. On Linux it only reinstalls and never pulls. Turn it off with
> `unschedule`.

### Or let your agent do it

Paste this into a T3 Code thread:

```text
Install the ClickUp issues mod for T3 Code from https://github.com/yoelrosenthal/clickup-issues-mod

1. Clone it into ~/.t3/mods/clickup-issues (Windows: %USERPROFILE%\.t3\mods\clickup-issues).
2. Install: `clickup-mod.cmd install` on Windows, `sh clickup-mod.sh install` on macOS and Linux
   (Linux needs sudo).
3. Exit code 4 means T3 Code is open. You run inside T3 Code, so start the installer in a way that
   outlives it: on Windows `explorer.exe "<folder>\clickup-mod.cmd"`, on macOS
   `nohup sh clickup-mod.sh install --wait --start &`. Then ask me to quit T3 Code; the installer
   finishes and reopens it.
4. Run the same script with `schedule`, so the mod comes back after T3 Code updates. Tell me it
   also runs `git pull` in the mod folder every hour.
5. Tell me to paste my ClickUp API token in Settings > Source control & issues > ClickUp.
   Never ask for the token in chat.
```

## What you get

**Tasks in full.** Description with images, labels, assignees, and the list's own statuses. Edit
any of them from T3 Code.

<p align="center"><img src="docs/task.png" alt="A ClickUp task in T3 Code with its description, labels, assignees and status menu"></p>

**Comments as in ClickUp.** Formatting, checklists, mentions, task links and private images.
Pull requests linked in comments show in the task's history.

<p align="center"><img src="docs/comments.png" alt="ClickUp comments in T3 Code with an image, a mention, a quote, code and a pull request link"></p>

**Reply in Markdown.** It's posted with ClickUp's own formatting. Agents can comment, create and
close tasks too.

<p align="center"><img src="docs/write.png" alt="A reply posted from T3 Code with bold text and a bulleted list"></p>

**Lists per project,** from any workspace, space or folder.

<p align="center"><img src="docs/settings.png" alt="T3 Code settings with the ClickUp list picker open"></p>

<sub>Screenshots use a made-up workspace.</sub>

## Good to know

- **ClickUp gone after an update?** Install again, or use `schedule`. `status` tells you if it's
  installed.
- **Images** are served from your computer only (127.0.0.1), so other devices can't load them.
- **New lists** can take 10 minutes to show; **Refresh** on the Issues page picks up the rest.
- **Saving a description** rewrites it as Markdown.
- **Tested on Windows only.** macOS and Linux should work but haven't been tried. On **macOS**, if
  the install is blocked, allow your terminal in **Privacy & Security > App Management**. On
  **Linux**, use the `.deb` (not the AppImage); install needs `sudo`.

<details>
<summary>Commands</summary>

`clickup-mod.cmd <command>` on Windows, `sh clickup-mod.sh <command>` on macOS and Linux. Safe to
repeat, never asks questions.

| Command | |
|---|---|
| `install` / `uninstall` | Add or remove the mod. Disconnect ClickUp in Settings first if it's for good. |
| `update` | `git pull`, then install (on Windows with `--wait --notify`). |
| `status` | Is it installed, and does it fit this T3 Code? |
| `schedule` / `unschedule` | Run `update` on a timer (`--every <minutes>`, 5–1440, default 60). Logs to `clickup-mod.log`. |

Options: `--wait` (wait for T3 Code to quit and any update to finish), `--notify` (say so in a
system notification while waiting), `--start` (start it after), `--log <file>`, `--asar <path>`.
Exit codes: 0 done, 1 not installed, 2 error, 3 needs sudo, 4 T3 Code is open or updating.

On Linux the schedule runs as root from `/usr/local/lib/t3-clickup-mod`, only reinstalls (never
pulls), and logs to `/var/log/t3-clickup-mod.log`.

</details>

<details>
<summary>Limits</summary>

- No reactions, templates or full status history (ClickUp's API doesn't offer them).
- Tasks show their list's id, not its name. Custom task ids (`DEV-12`) and threaded replies aren't
  supported. Headings you write become bold lines.
- ClickUp links in chat open in the browser.
- A task opened by its link has no label picker. Pick **Any task opened by its link** to let a
  project change tasks outside its lists. A project with no lists can change any task your token
  reaches.
- Agents that name a task by id look in the project's first list; a link always works.
- Only the desktop app's own server loads the mod (not WSL, SSH or the standalone `t3`).

</details>

<details>
<summary>How it works</summary>

T3 Code has issue trackers built in, such as Linear and Jira. This mod adds ClickUp as one more.
The code stays in your mod folder; the T3 Code app gets one line.

```mermaid
flowchart LR
  subgraph app["T3 Code app (app.asar)"]
    cc["compileCache.cjs<br/>+ one line"]
    server["T3 Code server"]
  end
  subgraph mod["Your mod folder"]
    hook["server-hook.ts"]
    tracker["clickup.ts"]
    images["images.ts<br/>127.0.0.1"]
  end
  cc -- "① loads at start" --> hook
  hook -- "② adds ClickUp<br/>(in memory)" --> server
  server -- "③ tasks, comments" --> tracker
  tracker -- "your token" --> clickup[("ClickUp API")]
  window["T3 Code window"] -- "④ images" --> images
  images -- "your token" --> clickup
```

**① The one line.** T3 Code's app is an archive, `app.asar` (Windows:
`%LOCALAPPDATA%\Programs\t3code\resources`, macOS: `Contents/Resources` inside the app, Linux:
`/opt/<app>/resources`). Its server always loads `apps/desktop/dist-electron/compileCache.cjs`
first. The installer adds this to the end of that file:

```js
/*clickup-issues:…*/
if (process.env.ELECTRON_RUN_AS_NODE === "1" && require("node:worker_threads").isMainThread)
  try { require("<your mod folder>/server-hook.ts"); }
  catch (error) { console.error("[clickup-issues] not loaded:", error && error.message); }
/*clickup-issues:end*/
```

It runs only in T3 Code's server, not in the window or in agents. On macOS and Linux it also
runs only for the account that owns the mod folder. The markers keep a note of what was there,
so `uninstall` puts the file back as it was.

**② ClickUp added, in memory.** T3 Code's server is split into minified files. One of them
defines the issue tracker registry, which lists each tracker's driver. As that file loads,
`server-hook.ts` adds ClickUp to the list. Nothing is saved to disk:

```js
const drivers = new Map([[linear, …], [jira, …]]);              // as shipped (simplified)
const drivers = new Map([[linear, …], [jira, …], [clickup, …]]); // as the mod loads it
```

Minified names change with every T3 Code build, so the hook finds what ClickUp needs by what the
registry's own code does with it: Effect's `gen` and `callback`, the issue tracker host, and its
error type. If anything doesn't match exactly once, it changes nothing: T3 Code starts as usual
without ClickUp and logs `[clickup-issues]`. `status` runs the same check, so it tells you
whether a build fits before you install.

**③ Straight to ClickUp.** `clickup.ts` calls ClickUp's API from your computer with your token.
Nothing goes through any other server.

**④ Private images.** ClickUp keeps files behind sign-in, so `images.ts` fetches each image with
your token and serves it to the T3 Code window from 127.0.0.1. Each address is signed, so it opens
only that one image.

**Why updates remove it.** An update replaces `app.asar`, `compileCache.cjs` included, so the line
is gone until you install again. Your mod folder and settings stay.

**Why installing is safe during updates.** T3 Code's updater rewrites its files after T3 Code
quits, so the installer changes nothing while T3 Code or its updater is running. Only one install
runs at a time. The changed `app.asar` replaces the old one in a single rename, checked again just
before, so it is always wholly old or wholly new.

</details>

Development: Node 22.18+, then `node --test` and `npm install && npm run check`.

## Credits

Adapted from svetch's [pingdotgg/t3code#41482](https://github.com/pingdotgg/t3code/pull/41482).
Installer after [MajesteitBart/t3mods](https://github.com/MajesteitBart/t3mods), layout after
[tranquil-tr0/t3code-mods](https://github.com/tranquil-tr0/t3code-mods). MIT license, see
[LICENSE](LICENSE); third-party licenses in [NOTICE.md](NOTICE.md). Not affiliated with T3 Tools
or ClickUp.
