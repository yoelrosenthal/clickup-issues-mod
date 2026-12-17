# ClickUp issues mod for T3 Code

This folder is **live**:

- T3 Code loads `server-hook.ts` from here each time its server starts, so an edit takes effect
  on the next T3 Code restart.
- `main` is live for users, because every install's schedule pulls it hourly.
- The installer is `clickup-mod.cmd` on Windows and `sh clickup-mod.sh` on macOS and Linux.
- You run inside T3 Code, so `install` exits 4 while it is open. Start it so it outlives T3 Code
  (Windows: `explorer.exe "<folder>\clickup-mod.cmd"`; macOS and Linux:
  `nohup sh clickup-mod.sh install --wait --start &`), then ask the user to quit T3 Code. It
  installs and reopens T3 Code. On Linux it needs sudo, and exits 3 when it lacks it.
  `uninstall` reverts. Don't run `update` from inside T3 Code: on Windows it waits for T3 Code to
  be quit.

**Porting:** when `status` says "does not fit", or before you change `server-hook.ts` or
`install.ts`, follow [docs/porting.md](docs/porting.md).
