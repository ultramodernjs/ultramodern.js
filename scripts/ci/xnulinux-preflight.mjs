import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Requirements audited at this revision, not a moving README.
export const xnulinuxRevision = 'b180a6a425fb8b67f1a064deadeda5df897bc74c';

function read(file) {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function command(binary, args) {
  try {
    return execFileSync(binary, args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function assessHost(host) {
  const check = (id, supported, observed) => ({
    id,
    status: supported === null ? 'unknown' : supported ? 'pass' : 'fail',
    observed,
  });
  const capabilities = /^CapEff:\s*([a-f0-9]+)$/imu.exec(
    host.privilegedStatus ?? '',
  )?.[1];
  const canLoadModules = capabilities
    ? (BigInt(`0x${capabilities}`) & (1n << 16n)) !== 0n
    : null;
  const featureLines = (host.cpuInfo ?? '')
    .split('\n')
    .filter(line => /^Features\s*:/iu.test(line));
  const pac = featureLines.length
    ? featureLines.every(line => /\bpaca\b/u.test(line))
    : null;
  const checks = [
    check(
      'linux-arm64',
      host.platform === 'linux' && host.arch === 'arm64',
      `${host.platform}/${host.arch}`,
    ),
    check('pointer-authentication', pac, featureLines),
    check(
      '4096-byte-pages',
      host.pageBytes === null ? null : host.pageBytes === 4096,
      host.pageBytes,
    ),
    // MemTotal is usable Linux memory, not physical inventory. A boot carve-out
    // hides RAM from Linux, so report this rather than rejecting a reserved host.
    check(
      '16GB-unreserved-host-memory',
      host.commandLine && /\bmem=/u.test(host.commandLine)
        ? null
        : host.memoryBytes >= 16_000_000_000,
      host.memoryBytes,
    ),
    check(
      'module-loading-enabled',
      host.modulesDisabled === null ? null : host.modulesDisabled === '0',
      host.modulesDisabled,
    ),
    check('privileged-CAP_SYS_MODULE', canLoadModules, capabilities ?? null),
    check('running-kernel-build-headers', host.kernelHeaders, host.kernel),
    check(
      'boot-memory-carve-out-requested',
      host.commandLine === null ? null : /\bmem=/u.test(host.commandLine),
      host.commandLine,
    ),
    check('user-supplied-macos-disk', host.diskSupplied, host.diskSupplied),
  ];
  return {
    schema: 'xnulinux-preflight/v1',
    xnulinuxRevision,
    sourceSha: host.sourceSha,
    runner: {
      name: host.runnerName,
      platform: host.platform,
      arch: host.arch,
      kernel: host.kernel,
      cpuCount: host.cpuCount,
      memoryBytes: host.memoryBytes,
    },
    checks,
    verdict: checks.some(item => item.status === 'fail')
      ? 'blocked'
      : 'requires-manual-boot-validation',
    // A mem= boot argument alone cannot prove the carve-out is safe. Kernel
    // signatures, disk preparation and XNU boot must still be verified live.
    bootAttempted: false,
    darwinWorkloadExecuted: false,
    speedup: null,
  };
}

export function probeHost() {
  const platform = process.platform;
  const disk = process.env.XNULINUX_MACOS_DISK;
  let diskSupplied = false;
  if (disk) {
    try {
      diskSupplied = statSync(disk).isFile() && statSync(disk).size > 0;
    } catch {
      diskSupplied = false;
    }
  }
  const pages = platform === 'linux' ? command('getconf', ['PAGESIZE']) : null;
  return assessHost({
    platform,
    arch: process.arch,
    kernel: os.release(),
    cpuCount: os.availableParallelism(),
    memoryBytes: os.totalmem(),
    cpuInfo: platform === 'linux' ? read('/proc/cpuinfo') : null,
    pageBytes: pages === null ? null : Number(pages),
    modulesDisabled: read('/proc/sys/kernel/modules_disabled'),
    privilegedStatus:
      platform === 'linux'
        ? command('sudo', ['-n', 'cat', '/proc/self/status'])
        : null,
    kernelHeaders: existsSync(`/lib/modules/${os.release()}/build/Makefile`),
    commandLine: read('/proc/cmdline'),
    diskSupplied,
    sourceSha: process.env.GITHUB_SHA ?? command('git', ['rev-parse', 'HEAD']),
    runnerName: process.env.RUNNER_NAME ?? os.hostname(),
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(JSON.stringify(probeHost(), null, 2));
}
