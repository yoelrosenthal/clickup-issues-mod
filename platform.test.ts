// Where T3 Code lives on each system. Runs on any system: paths are made up, never the real app.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultAsar, layoutOf } from "./platform.ts";

test("macOS: the .app bundle owns its helpers, and opens as an app", () => {
  const bundle = "/Applications/T3 Code (Nightly).app";
  const layout = layoutOf(`${bundle}/Contents/Resources/app.asar`, "darwin");
  assert.equal(layout.owns(`${bundle}/Contents/MacOS/T3 Code (Nightly)`), true);
  assert.equal(layout.owns(`${bundle}/Contents/Frameworks/T3 Code (Nightly) Helper.app/Contents/MacOS/T3 Code (Nightly) Helper`), true);
  assert.equal(layout.owns("/Applications/T3 Code (Nightly).app.old/Contents/MacOS/x"), false);
  assert.deepEqual(layout.launch, { command: "open", args: [bundle] });
  assert.deepEqual(layout.fuseFiles, [`${bundle}/Contents/Frameworks/Electron Framework.framework/Electron Framework`]);
});

test("Linux and Windows: the app's folder owns its programs, and its main one starts it", (t) => {
  const platform = process.platform === "win32" ? "win32" : "linux";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3 layout "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "resources"));
  const main = platform === "win32" ? "T3 Code (Nightly).exe" : "t3code";
  for (const name of [main, "chrome-sandbox", "Uninstall T3 Code (Nightly).exe"]) fs.writeFileSync(path.join(root, name), "");
  const layout = layoutOf(path.join(root, "resources", "app.asar"), platform);
  assert.equal(layout.owns(path.join(root, main)), true);
  assert.equal(layout.owns(path.join(root, "chrome-sandbox")), true);
  assert.equal(layout.owns(path.join(root, "resources", "x")), false);
  assert.equal(layout.owns(path.join(path.dirname(root), "elsewhere", main)), false);
  assert.deepEqual(layout.launch, { command: path.join(root, main), args: [] });
  assert.deepEqual(layout.fuseFiles, [path.join(root, main)]);
});

test("an unknown folder has nothing to start", () => {
  assert.equal(layoutOf("/nowhere/resources/app.asar", "linux").launch, null);
});

test("Windows: the installed app's archive", () => {
  assert.equal(
    defaultAsar("win32", { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }),
    "C:\\Users\\x\\AppData\\Local\\Programs\\t3code\\resources\\app.asar",
  );
  assert.throws(() => defaultAsar("win32", {}), /--asar/);
});
