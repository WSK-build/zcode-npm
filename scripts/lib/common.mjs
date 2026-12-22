import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Windows 上 Git Bash 的 GNU tar 会把 "C:\\..." 当远程主机；优先使用系统自带 bsdtar。
export function tarExecutable() {
  if (process.platform === "win32") {
    return join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  }
  return "tar";
}

export function parseArgs(argv, defaults = {}) {
  const options = { ...defaults };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`未知参数：${arg}`);
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      options[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = next;
      index += 1;
    }
  }
  return options;
}

export function requireArgs(options, names) {
  const missing = names.filter((name) => options[name] === undefined || options[name] === "");
  if (missing.length > 0) throw new Error(`缺少参数：${missing.map((name) => `--${name}`).join(" ")}`);
}

export function isTrue(value) {
  return value === true || String(value).toLowerCase() === "true";
}

export function run(command, args, options = {}) {
  const { capture = false, allowFailure = false, ...spawnOptions } = options;
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...(capture ? { stdio: ["ignore", "pipe", "pipe"] } : { stdio: "inherit" }),
    ...spawnOptions,
  });
  if (result.error && !allowFailure) {
    throw new Error(`无法执行 ${command}：${result.error.message}`);
  }
  if (result.status !== 0 && !allowFailure) {
    const detail =
      capture && (result.stdout || result.stderr)
        ? `\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`
        : "";
    throw new Error(`${command} ${args.join(" ")} 失败（退出码 ${result.status}）${detail}`);
  }
  return result;
}

export function runCapture(command, args, options = {}) {
  return (run(command, args, { ...options, capture: true }).stdout ?? "").trim();
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function writeJson(file, value, spacing = 2) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, spacing)}\n`);
}

export async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(await readFile(file));
  return hash.digest("hex");
}

export function formatMb(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export async function loadConfig() {
  return readJson(resolve(repoRoot, "release.config.json"));
}

export function repositorySlug(config) {
  return process.env.GITHUB_REPOSITORY || config.repository;
}

export async function appendGitHubOutput(values) {
  const lines = Object.entries(values)
    .map(([key, value]) => `${key}=${String(value ?? "").replace(/[\r\n]+/g, " ")}`)
    .join("\n");
  const file = process.env.GITHUB_OUTPUT;
  if (file) await appendFile(file, `${lines}\n`);
  console.log(`[outputs]\n${lines}`);
}

export async function appendStepSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) await appendFile(file, `${markdown}\n`);
}

export async function listReleases({ repository, token, apiUrl }) {
  const base = (apiUrl || process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const releases = [];
  let complete = false;
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`${base}/repos/${repository}/releases?per_page=100&page=${page}`, {
      headers,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`读取 GitHub Releases 失败：HTTP ${response.status} ${body.slice(0, 300)}`);
    }
    const pageItems = await response.json();
    releases.push(...pageItems);
    if (pageItems.length < 100) {
      complete = true;
      break;
    }
  }
  if (!complete) {
    throw new Error("GitHub Release 数量超过分页上限（1000），拒绝在看不到全部历史时继续计算版本号");
  }
  return releases.filter((release) => !release.draft);
}

export function parseReleaseMeta(body) {
  if (!body) return undefined;
  const match = body.match(/<!--\s*zcode-release-meta:\s*(\{[\s\S]*?\})\s*-->/);
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]);
  } catch {
    return undefined;
  }
}

export async function fetchUpstreamVersion(upstreamRepositoryUrl, commit) {
  const raw = upstreamRepositoryUrl
    .replace("https://github.com/", "https://raw.githubusercontent.com/")
    .replace(/\/$/, "");
  const response = await fetch(`${raw}/${commit}/package.json?ts=${Date.now()}`);
  if (!response.ok) throw new Error(`读取上游 package.json 失败：HTTP ${response.status}`);
  const data = await response.json();
  if (typeof data.version !== "string" || !data.version) throw new Error("上游 package.json 缺少 version");
  return data.version;
}

export async function resolveUpstreamHead(config) {
  if (process.env.PLAN_UPSTREAM_COMMIT) {
    const commit = process.env.PLAN_UPSTREAM_COMMIT.trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`PLAN_UPSTREAM_COMMIT 非法：${commit}`);
    return commit;
  }
  const out = runCapture("git", ["ls-remote", config.upstream.git, `refs/heads/${config.upstream.branch}`]);
  const sha = out.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`无法解析上游提交：${out}`);
  return sha;
}
