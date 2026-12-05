import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (Number(process.versions.node.split(".")[0]) !== 24)
  throw new Error("Use Node.js 24 for the native runtime check");
async function files(directory) {
  const result = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (
      item.name.startsWith(".") ||
      item.name === "data" ||
      item.name === "node_modules"
    )
      continue;
    const target = path.join(directory, item.name);
    if (item.isDirectory()) result.push(...(await files(target)));
    else if (item.name.endsWith(".ts") && !item.name.endsWith(".test.ts"))
      result.push(target);
  }
  return result;
}
let checked = 0;
for (const file of [
  ...(await files(path.join(root, "server"))),
  ...(await files(path.join(root, "packages"))),
]) {
  const result = spawnSync(process.execPath, ["--check", file], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    process.stderr.write(
      result.stderr || "Native TypeScript syntax check failed\n",
    );
    process.exitCode = 1;
    break;
  }
  checked++;
}
console.log(
  JSON.stringify({
    node: process.versions.node,
    checkedRuntimeFiles: checked,
    ok: !process.exitCode,
  }),
);
