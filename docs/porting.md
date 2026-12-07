# Porting to a new T3 Code build

The server is minified and code-split under `apps/server/dist/*.mjs`, in `resources/server.asar`
on Windows and inside `app.asar` on macOS and Linux. T3 Code's executable is its runtime: run it
with `ELECTRON_RUN_AS_NODE=1` to use it as Node. Do each step in order; a step is done only when
its **Done** line holds.

1. **Extract.** With T3 Code's runtime and `ELECTRON_NO_ASAR=1` also set, read the archive's
   files and write the `.mjs` files to a scratch folder.
   **Done:** the chunk that contains `` `t3/issue/IssueTrackerRegistry` `` is on disk.
2. **Contract.** `contract.ts`'s header names the upstream files and the commit it was verified
   against. Diff those files in `pingdotgg/t3code` up to the new build's tag.
   **Done:** every tracker-facing change is ported, and the header names the new build.
3. **Patch.** Minified names change every build, so anchor patterns on string literals and code
   shape. Each pattern must match exactly once; otherwise `patchSource` returns null and T3 Code
   runs unpatched.
   **Done:** `patchSource` on the real chunk returns a result.
4. **Prove.** Load the patched chunk with T3 Code's runtime. Run ClickUp's driver `make`, then
   call `getViewer` with a fake token.
   **Done:** it fails with T3 Code's own `IssueTrackerError` and reason `unauthenticated`.
5. **Install a copy.** Copy the installed app into a scratch folder, keeping its layout: on macOS
   the whole `.app`; on Windows and Linux the executable plus `resources/` with its archives. Run
   `install`, `status` and `uninstall`, each with `--asar <copy's app.asar>`.
   **Done:** `install` and `status` exit 0, and `uninstall` restores `app.asar` byte for byte.
6. **Document.** **Done:** README's "How it works" matches the mechanism.
