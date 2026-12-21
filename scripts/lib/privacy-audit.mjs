import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

// 本地隐私审计规则：禁止提交本地绝对路径、真实密钥/凭据、非 noreply 邮箱等。
const SKIP_DIRS = new Set([".git", "node_modules", ".build", "dist"]);

export const DEFAULT_RULES = [
  {
    id: "windows-user-path",
    description: "Windows 用户目录绝对路径",
    pattern: /[A-Za-z]:[\\/]+Users[\\/]+(?!<|\$\{|%|runner(?:admin)?\b)[^\s"'`<>|]+/g,
  },
  {
    id: "windows-local-project-path",
    description: "本地工作区/数据目录绝对路径",
    pattern: /[A-Za-z]:[\\/]+(?:PROJECT\d*|PROJECTS?|ProgramData|Software|Desktop|Documents and Settings)[\\/]+[^\s"'`<>|]*/gi,
  },
  {
    id: "unix-user-path",
    description: "Unix/macOS 用户目录绝对路径",
    pattern: /\/(?:Users|home)\/(?!runner(?:admin)?\b|user\b|<|\$\{)[A-Za-z0-9._-]+\/[^\s"'`<>|]+/g,
  },
  {
    id: "unix-root-path",
    description: "/root 下绝对路径",
    // 排除仓库相对路径中的 src/root/types.ts 这类子目录，只匹配 root 用户 home 的绝对路径。
    pattern: /(^|[^A-Za-z0-9._/-])\/root\/[A-Za-z0-9._/-]+/g,
  },
  {
    id: "credential-secret-assignment",
    description: "疑似硬编码凭据赋值",
    pattern: /\b(?:ZCODE_CREDENTIAL_SECRET|NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{16,}/g,
  },
  {
    id: "generic-secret-assignment",
    description: "疑似硬编码密钥/密码赋值",
    pattern: /\b[A-Za-z0-9_]*(?:api[_-]?key|secret|password|auth[_-]?token)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
  },
  {
    id: "github-token",
    description: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    id: "api-key-prefix",
    description: "常见 API Key 前缀",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
  },
  {
    id: "private-key",
    description: "私钥内容",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
  },
  {
    id: "personal-email",
    description: "非 noreply/示例邮箱",
    pattern: /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    filter: (match) => !/@(?:users\.noreply\.github\.com|example\.(?:com|invalid|org)|noreply\.github\.com)$/i.test(match),
  },
];

const BINARY_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".exe", ".node", ".gz", ".tgz", ".zip"];

function shouldSkipFile(name) {
  const lower = name.toLowerCase();
  return BINARY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

async function* walk(root) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(join(root, entry.name));
    } else if (entry.isFile()) {
      yield join(root, entry.name);
    }
  }
}

export async function scanTextFile(file, { root, rules = DEFAULT_RULES } = {}) {
  const info = await stat(file);
  const rel = root ? relative(root, file).split(sep).join("/") : file;
  if (info.size > 2 * 1024 * 1024) {
    return [
      {
        rule: "skipped-large",
        description: "文本候选文件超过 2MB，未扫描",
        file: rel,
        line: 0,
        excerpt: `${info.size} bytes`,
      },
    ];
  }
  const raw = await readFile(file);
  if (raw.subarray(0, 8192).includes(0)) return [];
  const text = raw.toString("utf8");
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (const rule of rules) {
    for (let index = 0; index < lines.length; index += 1) {
      rule.pattern.lastIndex = 0;
      let match;
      while ((match = rule.pattern.exec(lines[index])) !== null) {
        const value = match[0];
        if (rule.filter && !rule.filter(value, match)) continue;
        findings.push({
          rule: rule.id,
          description: rule.description,
          file: root ? relative(root, file).split(sep).join("/") : file,
          line: index + 1,
          excerpt: lines[index].trim().slice(0, 160),
        });
      }
    }
  }
  return findings;
}

export async function scanPaths(paths, options = {}) {
  const findings = [];
  for (const target of paths) {
    const info = await stat(target).catch(() => undefined);
    if (!info) {
      findings.push({ rule: "missing", description: "路径不存在", file: target, line: 0, excerpt: "" });
      continue;
    }
    if (info.isDirectory()) {
      for await (const file of walk(target)) {
        if (shouldSkipFile(file)) continue;
        findings.push(...(await scanTextFile(file, { ...options, root: options.root ?? target })));
      }
    } else if (!shouldSkipFile(target)) {
      findings.push(...(await scanTextFile(target, options)));
    }
  }
  return findings;
}

export function formatFindings(findings) {
  if (findings.length === 0) return "[privacy] 未发现本地路径/凭据/个人邮箱等敏感信息";
  return findings
    .map(
      (item) =>
        `[privacy] ${item.rule} ${item.file}:${item.line} (${item.description})\n  ${item.excerpt}`,
    )
    .join("\n");
}
