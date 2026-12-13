/**
 * Cloudflare 增强辅助：从 GitHub 仓库一键拉取 Tarball、解析 wrangler.toml/jsonc 并部署 Worker
 *
 * 使用 Web 标准 DecompressionStream("gzip") + 纯 TS USTAR 解析器，
 * 零原生依赖，同时兼容 Cloudflare Workers 与 Node.js 自建运行环境。
 */
import type { CloudflareClient } from "./cloudflare";

export function parseGithubRepo(repoUrl: string): { owner: string; repo: string } {
  let cleaned = String(repoUrl || "").trim().replace(/\/+$/, "");
  if (cleaned.endsWith(".git")) cleaned = cleaned.slice(0, -4);
  let parts: string[] = [];
  if (cleaned.includes("github.com/")) {
    parts = cleaned.split("github.com/", 2)[1].split("/").filter(Boolean).slice(0, 2);
  } else if (cleaned.includes("/") && !cleaned.startsWith("http")) {
    parts = cleaned.split("/").filter(Boolean).slice(0, 2);
  } else {
    throw new Error("仓库格式应为 owner/repo 或完整 GitHub URL");
  }
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error("无法解析 GitHub 仓库 owner/repo");
  }
  return { owner: parts[0], repo: parts[1] };
}

interface TarEntry {
  name: string;
  bytes: Uint8Array;
}

function readAscii(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end++;
  return new TextDecoder().decode(buf.subarray(start, end));
}

function parseOctal(buf: Uint8Array, start: number, len: number): number {
  const str = readAscii(buf, start, len).trim();
  if (!str) return 0;
  const val = parseInt(str, 8);
  return Number.isFinite(val) ? val : 0;
}

export async function ungzipAndParseTar(gzipBytes: ArrayBuffer): Promise<TarEntry[]> {
  const ds = new DecompressionStream("gzip");
  const decompressedStream = new Response(gzipBytes).body!.pipeThrough(ds);
  const tarBuf = new Uint8Array(await new Response(decompressedStream).arrayBuffer());

  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readAscii(header, 0, 100);
    const size = parseOctal(header, 124, 12);
    const typeFlag = header[156];
    const prefix = readAscii(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;

    offset += 512;
    const dataEnd = offset + size;
    // '0' (48) or NUL (0) = regular file
    if ((typeFlag === 48 || typeFlag === 0) && fullName && size >= 0 && dataEnd <= tarBuf.length) {
      entries.push({
        name: fullName.replace(/^\.\//, ""),
        bytes: tarBuf.slice(offset, dataEnd),
      });
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

export async function deployWorkerFromGithub(params: {
  client: CloudflareClient;
  cfAccountId: string;
  repoUrl: string;
  branch?: string;
  workerName?: string;
  githubToken?: string;
  entryOverride?: string;
  moduleFormat?: "auto" | "esm" | "sw";
  compatibilityDate?: string;
  vars?: Record<string, string>;
  customDomain?: { zoneId: string; hostname: string } | null;
  route?: { zoneId: string; pattern: string } | null;
}): Promise<{
  id: string;
  format: "esm" | "sw";
  entry: string;
  size: number;
  steps: string[];
  bound_domain?: string;
  bound_route?: string;
}> {
  const steps: string[] = [];
  const { owner, repo } = parseGithubRepo(params.repoUrl);
  const branch = String(params.branch || "main").trim() || "main";
  const targetName = String(params.workerName || repo).trim();
  const token = String(params.githubToken || "").trim();

  steps.push(`拉取 GitHub 仓库 ${owner}/${repo}@${branch} ...`);

  const headers: Record<string, string> = { "User-Agent": "DNSHE-Panel/1.0" };
  if (token) headers.Authorization = `Bearer ${token}`;

  let resp = await fetch(
    `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/refs/heads/${encodeURIComponent(branch)}`,
    { headers }
  );
  if (!resp.ok && token) {
    resp = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(branch)}`,
      { headers }
    );
  }
  if (!resp.ok) {
    throw new Error(
      `GitHub 仓库下载失败 (HTTP ${resp.status})，私有仓库请提供带 Contents:Read 权限的 Token`
    );
  }

  let entries: TarEntry[];
  try {
    entries = await ungzipAndParseTar(await resp.arrayBuffer());
  } catch (e: unknown) {
    throw new Error(`仓库压缩包解析失败: ${e instanceof Error ? e.message : "未知错误"}`);
  }

  let entryRel = String(params.entryOverride || "").trim().replace(/^\.\//, "");
  const decoder = new TextDecoder();

  if (!entryRel) {
    for (const item of entries) {
      if (
        item.name.endsWith("/wrangler.toml") ||
        item.name.endsWith("/wrangler.jsonc") ||
        item.name.endsWith("/wrangler.json") ||
        item.name === "wrangler.toml" ||
        item.name === "wrangler.jsonc" ||
        item.name === "wrangler.json"
      ) {
        const text = decoder.decode(item.bytes);
        const match = text.match(/(?:^|\n)\s*"?main"?\s*[:=]\s*["']([^"']+)["']/);
        if (match && match[1]) {
          entryRel = match[1].replace(/^\.\//, "");
          const configName = item.name.includes("/") ? item.name.split("/").slice(1).join("/") : item.name;
          steps.push(`从 ${configName} 解析入口文件: ${entryRel}`);
          break;
        }
      }
    }
  }

  let matched: TarEntry | undefined;
  if (entryRel) {
    matched = entries.find((e) => e.name.endsWith("/" + entryRel) || e.name === entryRel);
    if (!matched) {
      throw new Error(`入口文件不存在: ${entryRel}`);
    }
  } else {
    const candidates = [
      "src/index.js",
      "src/worker.js",
      "worker.js",
      "index.js",
      "src/index.mjs",
      "worker.mjs",
      "index.mjs",
    ];
    for (const cand of candidates) {
      matched = entries.find((e) => e.name.endsWith("/" + cand) || e.name === cand);
      if (matched) {
        steps.push(`自动命中默认入口文件: ${cand}`);
        break;
      }
    }
  }

  if (!matched) {
    throw new Error("未找到单文件 JS Worker 入口（支持 wrangler.toml main 或 index.js/worker.js）");
  }

  const code = decoder.decode(matched.bytes);
  const relEntry = matched.name.includes("/") ? matched.name.split("/").slice(1).join("/") : matched.name;
  steps.push(`读取代码成功（${code.length} 字符），正在部署到 Worker [${targetName}] ...`);

  const deployed = await params.client.deployWorkerScript(
    params.cfAccountId,
    targetName,
    code,
    params.moduleFormat || "auto",
    { compatibilityDate: params.compatibilityDate, vars: params.vars }
  );
  steps.push(`部署完成: ${deployed.id} (${deployed.format})`);

  let boundDomain: string | undefined;
  if (params.customDomain?.zoneId && params.customDomain?.hostname) {
    const dom = await params.client.upsertWorkerDomain(
      params.cfAccountId,
      params.customDomain.zoneId,
      params.customDomain.hostname,
      deployed.id
    );
    boundDomain = dom.hostname;
    steps.push(`已绑定自定义域名: https://${dom.hostname}`);
  }

  let boundRoute: string | undefined;
  if (params.route?.zoneId && params.route?.pattern) {
    const rt = await params.client.createWorkerRoute(
      params.route.zoneId,
      params.route.pattern,
      deployed.id
    );
    boundRoute = rt.pattern;
    steps.push(`已绑定路由规则: ${rt.pattern}`);
  }

  return {
    id: deployed.id,
    format: deployed.format,
    entry: relEntry,
    size: code.length,
    steps,
    ...(boundDomain ? { bound_domain: boundDomain } : {}),
    ...(boundRoute ? { bound_route: boundRoute } : {}),
  };
}
