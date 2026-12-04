#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { startAuthProxy } from './auth-proxy.mjs';
import { ensureDependencies, hydratePath } from './installer.mjs';

// Pinned commit SHA for Serena v2.1.0 so uvx skips remote `git fetch` on cached runs.
const DEFAULT_SERENA_REF = '5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc';
const DEFAULT_STARTUP_TIMEOUT_SEC = 300;
const IS_WIN = process.platform === 'win32';
const PKG_VERSION = JSON.parse(
  fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json'),
    'utf8'
  )
).version;

function printHelp() {
  console.log(`
Serena MCP Gateway (跨平台单项目 / 多项目并行启动器)

用法:
  serena-mcp                                   全局模式（未锁定项目，端口 /mcp）
  serena-mcp <项目目录>                        单项目模式（端点 /mcp）
  serena-mcp <目录1> <目录2> [...]             多项目并行（同隧道按 /p/<名称>/mcp 分流）
  serena-mcp web=<目录1> api=<目录2>           多项目并行并自定义路由名
  serena-mcp --config <projects.json>          从 JSON 配置文件批量并行启动

选项:
  -c, --config <path>    项目配置 JSON（支持数组或 {"别名": "路径"} 对象）
  -p, --port <number>    起始本地端口（默认 9121，冲突时自动顺延，支持多终端并行）
  -t, --token <token>    自定义 Bearer Token（>=32 字符；默认每次随机生成）
      --serena-ref <ref>  Serena release tag 或完整 40 位 commit SHA（默认 v2.1.0 固定 SHA）
      --timeout <sec>     等待 Serena 就绪的超时秒数（默认 300）
      --allow-remote-install  允许执行 uv 官方远端安装脚本
      --context <name>   传给 Serena 的 --context（默认 claude-code）
      --no-tunnel        仅启动本地 Serena + OAuth 代理，不启动 cloudflared
      --tunnel-direct    启动 cloudflared 时清除代理环境变量（直连模式）
      --tunnel-token <t> 使用 Cloudflare Named Tunnel Token（建议用 CLOUDFLARE_TUNNEL_TOKEN 环境变量，避开 429）
      --tunnel-url <url> 配合 --tunnel-token 指定公网 HTTPS 域名（如 https://mcp.example.com）
      --setup            仅检查并自动安装缺失依赖（uvx / cloudflared），不启动服务
      --no-auto-install  缺依赖时仅提示手动安装命令，不自动安装
  -v, --version          显示当前版本号
  -h, --help             显示帮助信息

多终端并行:
  直接在不同终端分别运行 serena-mcp <目录A> 与 serena-mcp <目录B> 即可，
  端口会自动避让，互不冲突。
`.trim());
}

function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function slugify(name) {
  const cleaned = String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
}

function parseProjectSpec(spec) {
  // Support `alias=path` without breaking Windows drive letters like `C:\repo`
  const eqIdx = spec.indexOf('=');
  let alias = '';
  let rawPath = spec;
  if (eqIdx > 0) {
    alias = spec.slice(0, eqIdx).trim();
    rawPath = spec.slice(eqIdx + 1).trim();
  }
  const resolved = path.resolve(expandHome(rawPath));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`项目目录不存在或不是文件夹: ${rawPath} (解析为 ${resolved})`);
  }
  const baseName = alias || path.basename(resolved);
  return {
    name: baseName,
    slug: slugify(baseName),
    projectPath: resolved,
  };
}

function loadConfigProjects(configPath) {
  const resolved = path.resolve(expandHome(configPath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`配置文件不存在: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  const specs = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        specs.push(parseProjectSpec(item));
      } else if (item && typeof item === 'object' && item.path) {
        const label = item.name ? `${item.name}=${item.path}` : item.path;
        specs.push(parseProjectSpec(label));
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [name, dir] of Object.entries(raw)) {
      if (typeof dir === 'string') {
        specs.push(parseProjectSpec(`${name}=${dir}`));
      }
    }
  } else {
    throw new Error('配置文件格式应为路径数组或 {"别名": "路径"} 对象');
  }
  return specs;
}

function parseArgs(argv) {
  const opts = {
    basePort: 9121,
    token: process.env.MCP_TOKEN || '',
    serenaRef: DEFAULT_SERENA_REF,
    startupTimeoutSec: DEFAULT_STARTUP_TIMEOUT_SEC,
    allowRemoteInstall: false,
    context: 'claude-code',
    noTunnel: false,
    tunnelDirect: false,
    tunnelToken: process.env.CLOUDFLARE_TUNNEL_TOKEN || '',
    tunnelUrl: process.env.CLOUDFLARE_TUNNEL_URL || '',
    setup: false,
    noAutoInstall: false,
    version: false,
    help: false,
    projects: [],
  };

  function readValue(flag, value) {
    if (!value || value.startsWith('-')) throw new Error(`${flag} 需要指定参数值`);
    return value;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--no-tunnel') {
      opts.noTunnel = true;
    } else if (arg === '--tunnel-direct') {
      opts.tunnelDirect = true;
    } else if (arg === '--tunnel-token') {
      opts.tunnelToken = readValue(arg, argv[++i]);
      console.warn('[Security] 命令行 Tunnel Token 可能出现在历史记录中，建议使用 CLOUDFLARE_TUNNEL_TOKEN 环境变量。');
    } else if (arg === '--tunnel-url') {
      const rawUrl = readValue(arg, argv[++i]).replace(/\/+$/, '');
      if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(rawUrl)) {
        throw new Error(`无效 --tunnel-url（需为 https:// 域名）: ${rawUrl}`);
      }
      opts.tunnelUrl = rawUrl;
    } else if (arg === '--setup') {
      opts.setup = true;
    } else if (arg === '--no-auto-install') {
      opts.noAutoInstall = true;
    } else if (arg === '-p' || arg === '--port') {
      const val = Number(readValue(arg, argv[++i]));
      if (!Number.isInteger(val) || val < 1024 || val > 65535) {
        throw new Error(`无效端口号: ${argv[i]}`);
      }
      opts.basePort = val;
    } else if (arg === '-t' || arg === '--token') {
      opts.token = readValue(arg, argv[++i]);
      console.warn('[Security] 命令行 Token 可能出现在历史记录或进程列表中，建议使用 MCP_TOKEN 环境变量。');
    } else if (arg === '--context') {
      opts.context = readValue(arg, argv[++i]);
    } else if (arg === '--allow-remote-install') {
      opts.allowRemoteInstall = true;
    } else if (arg === '--timeout') {
      const val = Number(readValue(arg, argv[++i]));
      if (!Number.isInteger(val) || val < 10 || val > 3600) {
        throw new Error(`无效超时时间（需 10~3600 秒）: ${argv[i]}`);
      }
      opts.startupTimeoutSec = val;
    } else if (arg === '--serena-ref') {
      opts.serenaRef = readValue(arg, argv[++i]);
      if (!/^(?:[0-9a-f]{40}|v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)$/i.test(opts.serenaRef)) {
        throw new Error('--serena-ref 需要 release tag 或完整 40 位 commit SHA');
      }
    } else if (arg === '-c' || arg === '--config') {
      const cfgPath = readValue(arg, argv[++i]);
      opts.projects.push(...loadConfigProjects(cfgPath));
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`);
    } else {
      opts.projects.push(parseProjectSpec(arg));
    }
  }

  const usedSlugs = new Set();
  for (const project of opts.projects) {
    const base = project.slug;
    for (let suffix = 2; usedSlugs.has(project.slug); suffix++) {
      project.slug = `${base}-${suffix}`;
    }
    usedSlugs.add(project.slug);
  }

  return opts;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

const portLockDir = path.join(os.homedir(), '.serena-mcp', 'ports');

async function allocateFreePort(startPort, locks) {
  fs.mkdirSync(portLockDir, { recursive: true, mode: 0o700 });
  for (let port = startPort; port <= 65535; port++) {
    const lock = path.join(portLockDir, String(port));
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    locks.set(port, lock);
    if (await isPortFree(port)) return port;
    releasePort(port, locks);
  }
  throw new Error('无法找到可用的本地端口');
}

function releasePort(port, locks) {
  const lock = locks.get(port);
  if (lock) {
    fs.rmdirSync(lock);
    locks.delete(port);
  }
}

function waitForPort(port, label, child, timeoutMs = DEFAULT_STARTUP_TIMEOUT_SEC * 1000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const hintTimer = setTimeout(() => {
      if (!settled) {
        console.log(
          `[Wait] 仍在等待 Serena [${label}] 就绪（若首次运行正在下载依赖，可能需要 1~3 分钟）...`
        );
      }
    }, 15_000);

    const cleanup = () => {
      clearTimeout(hintTimer);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    const onExit = (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`Serena [${label}] 在就绪前意外退出 (code=${code})`));
      }
    };
    const onError = (error) => {
      settled = true;
      cleanup();
      reject(error);
    };
    child.once('exit', onExit);
    child.once('error', onError);

    const probe = () => {
      if (settled) return;
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (settled) return;
        if (Date.now() - start >= timeoutMs) {
          settled = true;
          cleanup();
          reject(
            new Error(
              `等待 Serena [${label}] (端口 ${port}) 就绪超时（${Math.round(timeoutMs / 1000)}s）。` +
                '若开了 VPN TUN 模式或首次拉取较慢，可尝试关闭 TUN、使用 --timeout 600 或 --no-tunnel。'
            )
          );
          return;
        }
        setTimeout(probe, 500);
      });
    };

    probe();
  });
}

function pipePrefixed(stream, prefix, target = process.stdout) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        target.write(`${prefix} ${line}\n`);
      }
    }
  });
  stream.on('end', () => {
    if (buffer.trim()) {
      target.write(`${prefix} ${buffer}\n`);
    }
  });
}

async function killProcessTree(child) {
  if (!child.pid) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    return;
  }

  const group = -child.pid;
  try {
    process.kill(group, 'SIGTERM');
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      process.kill(group, 0);
    }
    process.kill(group, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') console.error(`[Shutdown] ${error.message}`);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err.message}`);
    process.exit(1);
  }

  if (opts.version) {
    console.log(`serena-mcp-gateway v${PKG_VERSION}`);
    process.exit(0);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  hydratePath();

  if (opts.setup) {
    await ensureDependencies({
      needTunnel: !opts.noTunnel,
      autoInstall: !opts.noAutoInstall,
      allowRemoteInstall: opts.allowRemoteInstall,
    });
    console.log('\n[OK] 所需依赖均已就绪。');
    process.exit(0);
  }

  await ensureDependencies({
    needTunnel: !opts.noTunnel,
    autoInstall: !opts.noAutoInstall,
    allowRemoteInstall: opts.allowRemoteInstall,
  });

  const token = opts.token || crypto.randomBytes(24).toString('hex');
  if (token.length < 32) {
    console.error('[参数错误] MCP_TOKEN 长度必须 >= 32 个字符');
    process.exit(1);
  }

  const children = [];
  const portLocks = new Map();
  const childEnv = { ...process.env };
  delete childEnv.MCP_TOKEN;
  let proxyServer = null;
  let shuttingDown = false;

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[Shutdown] 正在停止所有 Serena 实例与隧道...');
    if (proxyServer) {
      try {
        proxyServer.close();
      } catch {
        // ignore
      }
    }
    await Promise.all(children.map(killProcessTree));
    process.exit(exitCode);
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  process.on('exit', () => {
    for (const port of portLocks.keys()) releasePort(port, portLocks);
  });
  const isMultiProject = opts.projects.length > 1;
  const targets =
    opts.projects.length === 0
      ? [{ name: 'global', slug: '', projectPath: null }]
      : opts.projects;

  const routes = [];

  if (!opts.token) console.log(`本次会话 Bearer Token: ${token}`);
  console.log(`[Start] serena-mcp-gateway v${PKG_VERSION}`);
  console.log('[Auth] OAuth 授权 Access Token 有效期为 8 小时，过期后重新授权即可。');
  console.log('[Auth] OAuth 授权 Access Token 有效期为 8 小时，过期后重新授权即可。');

  if (opts.projects.length === 0) {
    console.log('[Mode] 全局多项目模式（可在对话中随时指定/切换项目路径）');
    console.log('[Security] 提示：全局模式允许授权客户端访问本机任意项目，建议优先传入具体项目目录以遵循最小权限原则。');
  } else if (opts.projects.length === 1) {
    console.log(`[Mode] 锁定单项目工作区: ${opts.projects[0].projectPath}`);
  } else {
    console.log(`[Mode] 多项目并行模式（共 ${opts.projects.length} 个项目同时启动）`);
  }

  async function startTarget(target) {
    if (shuttingDown) return;
    const port = await allocateFreePort(opts.basePort, portLocks);
    if (shuttingDown) return;
    const prefix = isMultiProject ? `/p/${target.slug}` : '';

    const serenaArgs = [
      '--from',
      `git+https://github.com/oraios/serena@${opts.serenaRef}`,
      'serena',
      'start-mcp-server',
      '--context',
      opts.context,
      '--transport',
      'streamable-http',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
    ];
    if (target.projectPath) {
      serenaArgs.push('--project', target.projectPath);
    }

    console.log(
      `[Start] 启动 Serena [${target.name}] -> 127.0.0.1:${port}${
        target.projectPath ? ` (${target.projectPath})` : ''
      }`
    );

    const child = spawn('uvx', serenaArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: !IS_WIN,
      env: childEnv,
    });
    children.push(child);

    pipePrefixed(child.stdout, `[serena:${target.name}]`, process.stdout);
    pipePrefixed(child.stderr, `[serena:${target.name}]`, process.stderr);

    await waitForPort(port, target.name, child, opts.startupTimeoutSec * 1000);
    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      console.error(`[Error] Serena [${target.name}] 已退出 (code=${code}, signal=${signal})`);
      void shutdown(1);
    });
    return { prefix, targetPort: port, name: target.name, projectPath: target.projectPath };
  }

  let proxyPort;
  try {
    console.log('[Wait] 等待所有 Serena 实例就绪（首次运行可能需要下载依赖）...');
    routes.push(...await Promise.all(targets.map(startTarget)));
    if (shuttingDown) return;

    for (let attempt = 0; attempt < 5; attempt++) {
      proxyPort = await allocateFreePort(Math.min(opts.basePort + 1, 65535), portLocks);
      if (shuttingDown) return;
      try {
        proxyServer = await startAuthProxy({
          listenPort: proxyPort,
          masterToken: token,
          routes,
          trustProxy: !opts.noTunnel,
          publicOrigin: opts.tunnelUrl,
        });
        break;
      } catch (error) {
        releasePort(proxyPort, portLocks);
        if (error.code !== 'EADDRINUSE' || attempt === 4) throw error;
      }
    }
  } catch (err) {
    console.error(`[Error] ${err.message}`);
    await shutdown(1);
    return;
  }

  const printEndpoints = (baseUrl) => {
    console.log('\n==================================================');
    console.log('Serena MCP 已就绪，复制以下地址到客户端:');
    console.log('--------------------------------------------------');
    for (const r of routes) {
      const endpoint = `${baseUrl}${r.prefix}/mcp`;
      const desc = r.projectPath ? `${r.name} (${r.projectPath})` : '全局模式';
      console.log(`  • ${desc}`);
      console.log(`    ${endpoint}`);
    }
    console.log('==================================================\n');
  };

  if (opts.noTunnel) {
    printEndpoints(`http://127.0.0.1:${proxyPort}`);
    return;
  }

  const cfEnv = { ...childEnv };
  delete cfEnv.CLOUDFLARE_TUNNEL_TOKEN;
  delete cfEnv.TUNNEL_TOKEN;
  if (opts.tunnelDirect) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      delete cfEnv[key];
    }
    console.log('[Tunnel] 已启用 --tunnel-direct：已清除 cloudflared 代理环境变量（若开 TUN 请同时在代理软件中放行 DIRECT）。');
  }

  const useNamedTunnel = Boolean(opts.tunnelToken);
  if (useNamedTunnel) {
    cfEnv.TUNNEL_TOKEN = opts.tunnelToken;
  }
  const cfArgs = useNamedTunnel
    ? ['tunnel', '--protocol', 'http2', 'run']
    : ['tunnel', '--protocol', 'http2', '--url', `http://127.0.0.1:${proxyPort}`];

  console.log(
    `[Start] 启动 Cloudflare ${useNamedTunnel ? 'Named ' : ''}Tunnel -> http://127.0.0.1:${proxyPort}`
  );
  const cf = spawn('cloudflared', cfArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached: !IS_WIN,
    env: cfEnv,
  });
  children.push(cf);

  let printedUrl = false;
  let tunnelRateLimited = false;
  if (useNamedTunnel && opts.tunnelUrl) {
    printedUrl = true;
    printEndpoints(opts.tunnelUrl);
  }

  const watchTunnelUrl = (chunk) => {
    const text = chunk.toString();
    process.stderr.write(text);
    if (/status 429|Tunnelstore request failed/i.test(text)) {
      tunnelRateLimited = true;
    }
    if (!printedUrl && !useNamedTunnel) {
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match) {
        printedUrl = true;
        printEndpoints(match[0]);
      }
    }
  };

  cf.stdout.on('data', watchTunnelUrl);
  cf.stderr.on('data', watchTunnelUrl);
  cf.on('error', (error) => {
    console.error(`[Error] cloudflared 启动失败: ${error.message}`);
    void shutdown(1);
  });
  cf.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[Error] cloudflared 已退出 (code=${code})`);
      if (tunnelRateLimited) {
        console.error(
          '[Hint] Cloudflare 临时隧道触发 429 限流（通常是 VPN/TUN 节点共享出口 IP 请求过多所致）。\n' +
            '       可选解决方式（无需关闭 TUN）：\n' +
            '       1) 在代理规则中将 cloudflared / *.trycloudflare.com / *.argotunnel.com 设为 DIRECT（直连）；\n' +
            '       2) 切换冷门代理节点或稍等 1~5 分钟重试（若走环境变量代理可加 --tunnel-direct）；\n' +
            '       3) 使用自有 Cloudflare Named Tunnel（设置 CLOUDFLARE_TUNNEL_TOKEN 或 --tunnel-token）；\n' +
            '       4) 仅本机使用时加 --no-tunnel。'
        );
      } else if (!printedUrl) {
        console.error(
          '[Hint] Cloudflare Tunnel 未能建立连接。若开启了 VPN TUN 模式，请在代理规则中将 cloudflared / *.trycloudflare.com / *.argotunnel.com 设为 DIRECT（直连），或尝试 --tunnel-direct / --no-tunnel。'
        );
      }
      shutdown(code || 1);
    }
  });
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
