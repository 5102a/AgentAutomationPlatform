import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * 跨平台 OS 级 7×24 保活守护配置生成与安装器。
 *
 * - macOS (`darwin`): `~/Library/LaunchAgents/com.aap.service.plist` (`KeepAlive=true`)
 * - Linux (`linux`): `~/.config/systemd/user/aap.service` (`Restart=always`)
 * - Windows (`win32`): Task Scheduler XML + `schtasks.exe`（使用 `pythonw.exe` 无黑框执行）
 *
 * 所有平台均运行 `scripts/windows.pyw service-foreground`，由 OS 守护进程直接托管监督器：
 * - 单进程崩溃先由监督器内部按角色隔离重启（退避 + 熔断）；
 * - 若监督器自身意外退出或宿主机重启，由 OS 守护自动重新拉起，实现双层 7×24 高可用。
 */

export type DaemonPlatform = 'win32' | 'darwin' | 'linux';

export interface DaemonSpecOptions {
  readonly platform?: NodeJS.Platform;
  readonly hostRoot: string;
  readonly launcherPath: string;
  readonly pythonPath: string;
  readonly homeDir?: string;
  readonly taskName?: string;
  readonly label?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface DaemonCommandStep {
  readonly program: string;
  readonly args: readonly string[];
  readonly ignoreError?: boolean;
}

export interface DaemonSpec {
  readonly platform: DaemonPlatform;
  readonly serviceName: string;
  readonly configPath: string;
  readonly content: string;
  readonly installCommands: readonly DaemonCommandStep[];
  readonly uninstallCommands: readonly DaemonCommandStep[];
  readonly statusCommand: DaemonCommandStep;
}

export interface DaemonActionResult {
  readonly ok: boolean;
  readonly platform: DaemonPlatform;
  readonly action: 'install' | 'uninstall' | 'status';
  readonly serviceName: string;
  readonly configPath: string;
  readonly installed: boolean;
  readonly dryRun: boolean;
  readonly content?: string;
  readonly commands?: readonly DaemonCommandStep[];
  readonly statusOutput?: string;
  readonly message: string;
}

const DEFAULT_MAC_LABEL = 'com.aap.service';
const DEFAULT_LINUX_UNIT = 'aap.service';
const DEFAULT_WIN_TASK = 'AAP-Service-Daemon';

function xmlEscape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function systemdQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function windowsQuoteArg(arg: string): string {
  if (!/[\s"]/.test(arg)) return arg;
  return `"${arg.replaceAll('"', '\\"')}"`;
}

function resolveSchtasksExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot?.trim() || 'C:\\Windows';
  const candidate = join(sysRoot, 'System32', 'schtasks.exe');
  return existsSync(candidate) ? candidate : 'schtasks.exe';
}

export function buildDaemonSpec(options: DaemonSpecOptions): DaemonSpec {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`不支持的操作系统平台：${platform}（仅支持 win32 / darwin / linux）。`);
  }
  const hostRoot = resolve(options.hostRoot);
  const launcherPath = resolve(options.launcherPath);
  const pythonPath = options.pythonPath.trim();
  if (!pythonPath) {
    throw new Error('缺少 Python 可执行文件路径。');
  }
  const home = resolve(options.homeDir ?? homedir());
  const daemonLogPath = join(hostRoot, '.local', 'daemon.log');
  const extraEnv: Record<string, string> = {
    AAP_LAUNCHER_ROOT: hostRoot,
    AAP_SUPERVISOR_AUTO_RESTART: '1',
    ...(options.env ?? {}),
  };

  if (platform === 'darwin') {
    const label = (options.label ?? DEFAULT_MAC_LABEL).trim();
    const configPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const envEntries = Object.entries(extraEnv)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `      <key>${xmlEscape(k)}</key>\n      <string>${xmlEscape(v)}</string>`)
      .join('\n');
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${xmlEscape(label)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${xmlEscape(pythonPath)}</string>`,
      `    <string>${xmlEscape(launcherPath)}</string>`,
      '    <string>service-foreground</string>',
      '  </array>',
      '  <key>WorkingDirectory</key>',
      `  <string>${xmlEscape(hostRoot)}</string>`,
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      envEntries,
      '  </dict>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <true/>',
      '  <key>ThrottleInterval</key>',
      '  <integer>10</integer>',
      '  <key>ExitTimeOut</key>',
      '  <integer>45</integer>',
      '  <key>StandardOutPath</key>',
      `  <string>${xmlEscape(daemonLogPath)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${xmlEscape(daemonLogPath)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    return {
      platform: 'darwin',
      serviceName: label,
      configPath,
      content,
      installCommands: [
        { program: 'launchctl', args: ['bootout', `${domain}/${label}`], ignoreError: true },
        { program: 'launchctl', args: ['bootstrap', domain, configPath] },
        { program: 'launchctl', args: ['kickstart', '-k', `${domain}/${label}`] },
      ],
      uninstallCommands: [
        { program: 'launchctl', args: ['bootout', `${domain}/${label}`], ignoreError: true },
      ],
      statusCommand: { program: 'launchctl', args: ['print', `${domain}/${label}`] },
    };
  }

  if (platform === 'linux') {
    const unitName = (options.label ?? DEFAULT_LINUX_UNIT).trim();
    const configPath = join(home, '.config', 'systemd', 'user', unitName);
    const envLines = Object.entries(extraEnv)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`);
    const execStart = [pythonPath, launcherPath, 'service-foreground'].map(systemdQuote).join(' ');
    const content = [
      '[Unit]',
      'Description=AAP (Agent Automation Platform) 7x24 Service Supervisor',
      'After=network-online.target',
      'Wants=network-online.target',
      'StartLimitIntervalSec=300',
      'StartLimitBurst=5',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${systemdQuote(hostRoot)}`,
      ...envLines,
      `ExecStart=${execStart}`,
      'Restart=always',
      'RestartSec=5',
      'KillSignal=SIGTERM',
      'TimeoutStopSec=45',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return {
      platform: 'linux',
      serviceName: unitName,
      configPath,
      content,
      installCommands: [
        { program: 'systemctl', args: ['--user', 'daemon-reload'] },
        { program: 'systemctl', args: ['--user', 'enable', '--now', unitName] },
      ],
      uninstallCommands: [
        { program: 'systemctl', args: ['--user', 'disable', '--now', unitName], ignoreError: true },
        { program: 'systemctl', args: ['--user', 'daemon-reload'], ignoreError: true },
      ],
      statusCommand: { program: 'systemctl', args: ['--user', 'status', '--no-pager', unitName] },
    };
  }

  // Windows (win32)
  const taskName = (options.taskName ?? DEFAULT_WIN_TASK).trim();
  const configPath = join(hostRoot, '.local', 'aap-daemon-task.xml');
  const argString = `${windowsQuoteArg(launcherPath)} service-foreground`;
  const content = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>AAP (Agent Automation Platform) 7x24 Service Supervisor (hidden pythonw)</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(pythonPath)}</Command>`,
    `      <Arguments>${xmlEscape(argString)}</Arguments>`,
    `      <WorkingDirectory>${xmlEscape(hostRoot)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
  const schtasks = resolveSchtasksExecutable();
  return {
    platform: 'win32',
    serviceName: taskName,
    configPath,
    content,
    installCommands: [
      { program: schtasks, args: ['/Create', '/TN', taskName, '/XML', configPath, '/F'] },
    ],
    uninstallCommands: [
      { program: schtasks, args: ['/Delete', '/TN', taskName, '/F'], ignoreError: true },
    ],
    statusCommand: { program: schtasks, args: ['/Query', '/TN', taskName, '/FO', 'LIST'] },
  };
}

async function runStep(step: DaemonCommandStep): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(step.program, [...step.args], {
      windowsHide: true,
      timeout: 15_000,
      encoding: 'utf8',
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? err.message ?? '').trim(),
    };
  }
}

export async function installServiceDaemon(
  options: DaemonSpecOptions & { readonly dryRun?: boolean },
): Promise<DaemonActionResult> {
  const spec = buildDaemonSpec(options);
  if (options.dryRun) {
    return {
      ok: true,
      platform: spec.platform,
      action: 'install',
      serviceName: spec.serviceName,
      configPath: spec.configPath,
      installed: existsSync(spec.configPath),
      dryRun: true,
      content: spec.content,
      commands: spec.installCommands,
      message: `[dry-run] 将写入 ${spec.configPath} 并注册 ${spec.platform} 7×24 保活守护 ${spec.serviceName}`,
    };
  }

  await mkdir(dirname(spec.configPath), { recursive: true });
  if (spec.platform === 'win32') {
    // Task Scheduler XML expects UTF-16LE with BOM when declared encoding="UTF-16".
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(spec.content, 'utf16le')]);
    await writeFile(spec.configPath, utf16);
  } else {
    await writeFile(spec.configPath, spec.content, 'utf8');
  }

  for (const step of spec.installCommands) {
    const res = await runStep(step);
    if (!res.ok && !step.ignoreError) {
      return {
        ok: false,
        platform: spec.platform,
        action: 'install',
        serviceName: spec.serviceName,
        configPath: spec.configPath,
        installed: false,
        dryRun: false,
        commands: spec.installCommands,
        statusOutput: res.stderr || res.stdout,
        message: `注册 ${spec.platform} 守护失败：${res.stderr || res.stdout || step.program}`,
      };
    }
  }

  return {
    ok: true,
    platform: spec.platform,
    action: 'install',
    serviceName: spec.serviceName,
    configPath: spec.configPath,
    installed: true,
    dryRun: false,
    commands: spec.installCommands,
    message: `已安装并启用 ${spec.platform} 7×24 保活守护：${spec.serviceName}（${spec.configPath}）`,
  };
}

export async function uninstallServiceDaemon(
  options: DaemonSpecOptions & { readonly dryRun?: boolean },
): Promise<DaemonActionResult> {
  const spec = buildDaemonSpec(options);
  if (options.dryRun) {
    return {
      ok: true,
      platform: spec.platform,
      action: 'uninstall',
      serviceName: spec.serviceName,
      configPath: spec.configPath,
      installed: existsSync(spec.configPath),
      dryRun: true,
      commands: spec.uninstallCommands,
      message: `[dry-run] 将卸载 ${spec.platform} 保活守护 ${spec.serviceName} 并清理 ${spec.configPath}`,
    };
  }

  for (const step of spec.uninstallCommands) {
    const res = await runStep(step);
    if (!res.ok && !step.ignoreError) {
      return {
        ok: false,
        platform: spec.platform,
        action: 'uninstall',
        serviceName: spec.serviceName,
        configPath: spec.configPath,
        installed: existsSync(spec.configPath),
        dryRun: false,
        statusOutput: res.stderr || res.stdout,
        message: `卸载 ${spec.platform} 守护失败：${res.stderr || res.stdout || step.program}`,
      };
    }
  }

  await rm(spec.configPath, { force: true }).catch(() => {});
  return {
    ok: true,
    platform: spec.platform,
    action: 'uninstall',
    serviceName: spec.serviceName,
    configPath: spec.configPath,
    installed: false,
    dryRun: false,
    message: `已卸载 ${spec.platform} 7×24 保活守护：${spec.serviceName}`,
  };
}

export async function readServiceDaemonStatus(
  options: DaemonSpecOptions,
): Promise<DaemonActionResult> {
  const spec = buildDaemonSpec(options);
  const filePresent = existsSync(spec.configPath);
  const probe = await runStep(spec.statusCommand);
  const installed = filePresent || probe.ok;
  return {
    ok: true,
    platform: spec.platform,
    action: 'status',
    serviceName: spec.serviceName,
    configPath: spec.configPath,
    installed,
    dryRun: false,
    statusOutput: probe.stdout || probe.stderr,
    message: installed
      ? `${spec.platform} 7×24 保活守护已安装：${spec.serviceName}（配置：${spec.configPath}）`
      : `${spec.platform} 7×24 保活守护未安装（运行 aap service install-daemon 可启用）`,
  };
}

export function resolveDaemonPythonPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const configured = env.AAP_SERVICE_PYTHON?.trim() || (platform === 'win32' ? env.AAP_RSI_PYTHONW?.trim() : '');
  if (configured && isAbsolute(configured)) return configured;
  if (platform === 'win32') {
    const dirs = (env.PATH ?? env.Path ?? '').split(';').map(item => item.trim()).filter(Boolean);
    for (const dir of dirs) {
      const candidate = join(dir, 'pythonw.exe');
      if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    return 'pythonw.exe';
  }
  for (const candidate of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'python3';
}
