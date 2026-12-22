import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { sha256File } from "./common.mjs";

/** 以文件名排序计算源码补丁清单；构建和正式版晋升必须使用同一规则。 */
export async function readPatchManifest(patchesDir) {
  const names = (await readdir(patchesDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".patch"))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new Error(`补丁目录为空或不存在：${patchesDir}`);
  return Promise.all(
    names.map(async (name) => ({
      name,
      sha256: await sha256File(join(patchesDir, name)),
    })),
  );
}

export function patchManifestsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every(
    (item, index) =>
      typeof item?.name === "string" &&
      typeof item?.sha256 === "string" &&
      item.name === right[index]?.name &&
      item.sha256 === right[index]?.sha256,
  );
}

export function formatPatchManifest(manifest) {
  return manifest.map((item) => `${item.name} (${item.sha256.slice(0, 12)}…)`).join(", ");
}
