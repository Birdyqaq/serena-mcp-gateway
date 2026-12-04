import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const LOCAL_BIN_DIR = path.join(os.homedir(), '.serena-mcp', 'bin');
const MIN_BINARY_BYTES = 100 * 1024;
const MAX_BINARY_BYTES = 200 * 1024 * 1024;

function getExtraSearchDirs() {
  const home = os.homedir();
  const dirs = [
    LOCAL_BIN_DIR,
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ];

  if (IS_WIN) {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 =
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    dirs.push(
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(localAppData, 'Programs', 'uv'),
      path.join(home, 'scoop', 'shims'),
      path.join(programFiles, 'cloudflared'),
      path.join(programFilesX86, 'cloudflared'),
      'C:\\ProgramData\\chocolatey\\bin'
    );
  } else if (IS_MAC) {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else {
    dirs.push('/usr/local/bin');
  }

  return dirs;
}

/**
 * Add common user/package-manager bin directories to process.env.PATH
 * so freshly installed binaries work immediately without restarting the shell.
 */
export function hydratePath() {
  const sep = path.delimiter;
  const current = (process.env.PATH || '').split(sep).filter(Boolean);
  const currentSet = new Set(
    current.map((p) => (IS_WIN ? p.toLowerCase() : p))
  );

  const toPrepend = [];
  for (const dir of getExtraSearchDirs()) {
    const key = IS_WIN ? dir.toLowerCase() : dir;
    if (!currentSet.has(key) && fs.existsSync(dir)) {
      toPrepend.push(dir);
      currentSet.add(key);
    }
  }

  if (toPrepend.length > 0) {
    process.env.PATH = [...toPrepend, ...current].join(sep);
  }
}

export function commandExists(cmd, { useShell = false } = {}) {
  const res = spawnSync(cmd, ['--version'], {
    stdio: 'ignore',
    shell: useShell,
  });
  return !res.error && res.status === 0;
}

function runStep(label, cmd, args, extraOpts = {}) {
  console.log(`[Setup] ${label}...`);
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: false,
    ...extraOpts,
  });
  return !res.error && res.status === 0;
}

function ensurePrivateBinDir() {
  fs.mkdirSync(LOCAL_BIN_DIR, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    try {
      fs.chmodSync(LOCAL_BIN_DIR, 0o700);
    } catch {
      // ignore
    }
  }
}

// SHA-256 values from the upstream 2026.11.2 GitHub release notes.
const CLOUDFLARED_VERSION = '2026.11.2';
const CLOUDFLARED_SHA256 = {
  'cloudflared-windows-386.exe': '272154d4b8a83a2a9bd55502ab27e721838c42772396751eb5a5fc4739c9f23a',
  'cloudflared-windows-amd64.exe': '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113',
  'cloudflared-darwin-amd64.tgz': '870dc2094f98befdd993c455234562be4eee51f8fca6e2e356df4579fa7e6766',
  'cloudflared-darwin-arm64.tgz': '8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55',
  'cloudflared-linux-amd64': '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf',
  'cloudflared-linux-arm64': '04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281',
  'cloudflared-linux-arm': 'd219494581180764c6d2454409691bb06879d01b43cdeae12476070a7e4e4762',
  'cloudflared-linux-386': '6bfb8ee3731194223d9a07f4a70f52c203525db5cccccbd55647a0d3c01641b1',
};

async function downloadFile(url, destPath, expectedSha256) {
  if (!url.startsWith('https://')) {
    throw new Error(`仅允许通过 HTTPS 下载: ${url}`);
  }
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_BINARY_BYTES) throw new Error('下载文件超过大小上限');
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks, size);
  if (buf.length < MIN_BINARY_BYTES || buf.length > MAX_BINARY_BYTES) {
    throw new Error(`下载文件大小异常 (${buf.length} bytes)，已中止写入`);
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha256 !== expectedSha256) {
    throw new Error('cloudflared SHA-256 与发行版预置校验值不匹配，已中止安装');
  }
  fs.writeFileSync(destPath, buf, { mode: 0o600, flag: 'wx' });
  console.log(`[Setup] SHA-256 校验通过: ${sha256}`);
}

async function installUv(allowRemoteInstall) {
  if (!allowRemoteInstall) {
    console.log('[Setup] 远端 uv 安装脚本需要显式授权。如需执行官方脚本，请传入 --allow-remote-install。');
  }
  if (IS_WIN) {
    if (commandExists('winget')) {
      if (
        runStep('通过 winget 安装 uv', 'winget', [
          'install',
          '--id',
          'astral-sh.uv',
          '-e',
          '--accept-source-agreements',
          '--accept-package-agreements',
        ])
      ) {
        hydratePath();
        if (commandExists('uvx')) return true;
      }
    }

    if (commandExists('scoop', { useShell: true })) {
      if (
        runStep('通过 scoop 安装 uv', 'scoop', ['install', 'uv'], {
          shell: true,
        })
      ) {
        hydratePath();
        if (commandExists('uvx')) return true;
      }
    }

    if (commandExists('choco', { useShell: true })) {
      if (
        runStep('通过 choco 安装 uv', 'choco', ['install', 'uv', '-y'], {
          shell: true,
        })
      ) {
        hydratePath();
        if (commandExists('uvx')) return true;
      }
    }

    // Zero-dependency official PowerShell installer (works without winget or admin)
    if (
      allowRemoteInstall && runStep(
        '执行来自 astral.sh 的官方 PowerShell 脚本（当前用户权限）',
        'powershell',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'ByPass',
          '-Command',
          'irm https://astral.sh/uv/install.ps1 | iex',
        ],
        { shell: false }
      )
    ) {
      hydratePath();
      if (commandExists('uvx')) return true;
    }

    if (commandExists('pip')) {
      if (runStep('尝试通过 pip 安装 uv', 'pip', ['install', '--user', 'uv'])) {
        hydratePath();
        if (commandExists('uvx')) return true;
      }
    }

    return false;
  }

  if (IS_MAC && commandExists('brew')) {
    if (runStep('通过 Homebrew 安装 uv', 'brew', ['install', 'uv'])) {
      hydratePath();
      if (commandExists('uvx')) return true;
    }
  }

  // macOS (without brew) / Linux fallback: official shell script
  if (
    allowRemoteInstall && runStep(
      '执行来自 astral.sh 的官方 Shell 脚本（当前用户权限）',
      'sh',
      ['-c', 'script=$(mktemp) || exit 1; trap \'rm -f "$script"\' EXIT; curl --proto "=https" -LsSf https://astral.sh/uv/install.sh -o "$script" && sh "$script"'],
      { shell: false }
    )
  ) {
    hydratePath();
    if (commandExists('uvx')) return true;
  }

  return false;
}

async function installCloudflared() {
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' }[process.arch];
  const suffix = IS_WIN ? '.exe' : IS_MAC ? '.tgz' : '';
  const asset = `cloudflared-${process.platform}-${arch}${suffix}`;
  const expectedSha256 = CLOUDFLARED_SHA256[asset];
  if (!expectedSha256) throw new Error(`此平台没有已校验的 cloudflared 安装包: ${asset}`);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serena-cloudflared-'));
  try {
    const downloaded = path.join(tempDir, asset);
    const url = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset}`;
    await downloadFile(url, downloaded, expectedSha256);
    if (IS_MAC && !runStep('解压已校验的 cloudflared', 'tar',
      ['-xzf', downloaded, '-C', tempDir, 'cloudflared'])) {
      throw new Error('无法解压 cloudflared');
    }
    const source = IS_MAC ? path.join(tempDir, 'cloudflared') : downloaded;
    if (!fs.lstatSync(source).isFile()) throw new Error('无效的 cloudflared 文件');

    ensurePrivateBinDir();
    const executable = IS_WIN ? 'cloudflared.exe' : 'cloudflared';
    const stagingDir = fs.mkdtempSync(path.join(LOCAL_BIN_DIR, '.install-'));
    try {
      const staged = path.join(stagingDir, executable);
      fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, path.join(LOCAL_BIN_DIR, executable));
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    hydratePath();
    return commandExists('cloudflared');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function printManualGuide(missing) {
  console.error(`\n[缺少依赖] 仍未找到: ${missing.join(', ')}\n`);
  if (IS_MAC) {
    const pkgs = [];
    if (missing.includes('uvx')) pkgs.push('uv');
    if (missing.includes('cloudflared')) pkgs.push('cloudflared');
    console.error(`macOS 手动安装:\n  brew install ${pkgs.join(' ')}\n`);
  } else if (IS_WIN) {
    console.error('Windows 手动安装 (无需 winget):');
    if (missing.includes('uvx')) {
      console.error(
        '  uv: powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
      );
    }
    if (missing.includes('cloudflared')) {
      console.error(
        '  cloudflared (.msi): https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.msi'
      );
    }
    console.error('\n安装完成后重新打开终端再运行。\n');
  } else {
    if (missing.includes('uvx')) {
      console.error('  uv: curl -LsSf https://astral.sh/uv/install.sh | sh');
    }
    if (missing.includes('cloudflared')) {
      console.error(
        '  cloudflared: https://github.com/cloudflare/cloudflared/releases/latest'
      );
    }
    console.error('');
  }
}

/**
 * Ensure required external binaries (uvx, and optionally cloudflared) are available.
 * Automatically installs missing tools using the best method available on the host OS.
 */
export async function ensureDependencies({
  needTunnel = true,
  autoInstall = true,
  allowRemoteInstall = false,
} = {}) {
  hydratePath();

  const checkMissing = () => {
    const list = [];
    if (!commandExists('uvx')) list.push('uvx');
    if (needTunnel && !commandExists('cloudflared')) list.push('cloudflared');
    return list;
  };

  let missing = checkMissing();
  if (missing.length === 0) return;

  if (!autoInstall) {
    printManualGuide(missing);
    process.exit(1);
  }

  console.log(
    `\n[Setup] 检测到缺少依赖: ${missing.join(', ')}，正在按当前系统自动选择合适方式安装...\n`
  );

  if (missing.includes('uvx')) {
    const ok = await installUv(allowRemoteInstall);
    if (ok) {
      console.log('[Setup] uv / uvx 安装成功！');
    } else {
      console.error('[Setup] uv / uvx 自动安装失败。');
    }
  }

  if (missing.includes('cloudflared')) {
    try {
      const ok = await installCloudflared();
      if (ok) {
        console.log('[Setup] cloudflared 安装成功！');
      } else {
        console.error('[Setup] cloudflared 自动安装失败。');
      }
    } catch (error) {
      console.error(`[Setup] cloudflared 自动安装失败: ${error.message}`);
      console.error('[Hint] 若仅在本机使用，可改用 --no-tunnel 跳过 cloudflared。');
    }
  }

  hydratePath();
  missing = checkMissing();
  if (missing.length > 0) {
    printManualGuide(missing);
    process.exit(1);
  }
}
