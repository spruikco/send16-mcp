/**
 * `npx send16-mcp install` — auto-write MCP config so Send16's 77-tool
 * server is one command away from working in every common host.
 *
 * Supported hosts:
 *   - Claude Desktop (Mac, Windows, Linux)
 *   - Cursor (.cursor/mcp.json — global, per-user)
 *   - Claude Code (~/.claude.json, user scope; same file `claude mcp add -s user` writes)
 *   - Windsurf (~/.codeium/windsurf/mcp_config.json)
 *
 * Usage:
 *   npx send16-mcp install                # every host that looks installed
 *   npx send16-mcp install claude-desktop # specific host only
 *   npx send16-mcp install --api-key sk_live_xxx   # bake key into config
 *
 * Idempotent: each host config is merged in (never overwritten).
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, platform } from 'node:os';

interface HostTarget {
  /** Stable identifier used on the CLI (--host=…) */
  id: string;
  /** Display name shown to the user */
  name: string;
  /** Absolute path to the config JSON we'll merge into */
  configPath: string;
  /** Path inside the JSON tree where `mcpServers` lives */
  serversKey: 'mcpServers' | 'mcp.servers';
  /** Exists when the host is installed (default: the config file's folder) */
  detectPath?: string;
}

const SERVER_NAME = 'send16';

function getHosts(): HostTarget[] {
  const home = homedir();
  const p = platform();
  const hosts: HostTarget[] = [];

  // Claude Desktop
  if (p === 'darwin') {
    hosts.push({
      id: 'claude-desktop',
      name: 'Claude Desktop (Mac)',
      configPath: join(home, 'Library/Application Support/Claude/claude_desktop_config.json'),
      serversKey: 'mcpServers',
    });
  } else if (p === 'win32') {
    hosts.push({
      id: 'claude-desktop',
      name: 'Claude Desktop (Windows)',
      configPath: join(process.env.APPDATA ?? home, 'Claude/claude_desktop_config.json'),
      serversKey: 'mcpServers',
    });
  } else {
    hosts.push({
      id: 'claude-desktop',
      name: 'Claude Desktop (Linux)',
      configPath: join(home, '.config/Claude/claude_desktop_config.json'),
      serversKey: 'mcpServers',
    });
  }

  // Cursor — global user config
  hosts.push({
    id: 'cursor',
    name: 'Cursor (global)',
    configPath: join(home, '.cursor/mcp.json'),
    serversKey: 'mcpServers',
  });

  // Claude Code — user-scoped servers live in ~/.claude.json (NOT
  // ~/.claude/settings.json, which Claude Code never reads mcpServers from).
  hosts.push({
    id: 'claude-code',
    name: 'Claude Code',
    configPath: join(home, '.claude.json'),
    serversKey: 'mcpServers',
    detectPath: join(home, '.claude'),
  });

  // Windsurf
  hosts.push({
    id: 'windsurf',
    name: 'Windsurf',
    configPath: join(home, '.codeium/windsurf/mcp_config.json'),
    serversKey: 'mcpServers',
  });

  return hosts;
}

interface InstallArgs {
  apiKey?: string;
  hosts?: string[];
  dryRun: boolean;
}

function parseArgs(argv: string[]): InstallArgs {
  const args: InstallArgs = { dryRun: false };
  const hostFilter: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api-key' || a === '-k') {
      args.apiKey = argv[++i];
    } else if (a.startsWith('--api-key=')) {
      args.apiKey = a.slice('--api-key='.length);
    } else if (a === '--dry-run') {
      args.dryRun = true;
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else if (!a.startsWith('-')) {
      hostFilter.push(a);
    }
  }
  if (hostFilter.length > 0) args.hosts = hostFilter;
  return args;
}

function printHelp(): void {
  process.stdout.write(`Send16 MCP installer

Usage:
  npx send16-mcp install [hosts...] [--api-key sk_live_xxx] [--dry-run]

Hosts (default: every host whose config folder already exists):
  claude-desktop   Claude Desktop (Mac / Windows / Linux)
  cursor           Cursor (global ~/.cursor/mcp.json)
  claude-code      Claude Code (~/.claude.json, user scope)
  windsurf         Windsurf (~/.codeium/windsurf/mcp_config.json)

Options:
  --api-key <key>  Bake an API key into the config (default: read SEND16_API_KEY from env)
  --dry-run        Print what would be written without touching disk
  --help, -h       This message

Examples:
  npx send16-mcp install
  npx send16-mcp install cursor claude-code
  npx send16-mcp install --api-key sk_live_xxxx
`);
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch (e) {
    process.stderr.write(`! Existing ${path} is not valid JSON; refusing to overwrite. ${(e as Error).message}\n`);
    process.exit(1);
  }
}

export async function runInstall(rawArgs: string[]): Promise<void> {
  const args = parseArgs(rawArgs);
  const apiKey = args.apiKey ?? process.env.SEND16_API_KEY;

  if (!apiKey) {
    process.stderr.write(
      `\nNo API key provided.\n\n` +
      `Pass one with --api-key sk_live_xxx, or set SEND16_API_KEY in your\n` +
      `environment and re-run. Get a free key at:\n` +
      `  https://app.send16.com/dashboard/developers\n` +
      `  npx create-send16\n\n`,
    );
    process.exit(1);
  }

  const allHosts = getHosts();
  // Named hosts are installed even if not detected; otherwise only touch
  // hosts that look installed, so we don't create config dirs for apps the
  // user doesn't have.
  const targets = args.hosts
    ? allHosts.filter((h) => args.hosts!.includes(h.id))
    : allHosts.filter((h) => existsSync(h.detectPath ?? dirname(h.configPath)));

  if (args.hosts && targets.length === 0) {
    process.stderr.write(`! Unknown host(s): ${args.hosts.join(', ')}\n`);
    process.stderr.write(`  Known hosts: ${allHosts.map((h) => h.id).join(', ')}\n`);
    process.exit(1);
  }

  if (targets.length === 0) {
    process.stderr.write(
      `! No supported MCP hosts found. Name one to install anyway:\n` +
      `  npx send16-mcp install ${allHosts.map((h) => h.id).join(' | ')}\n` +
      `Claude Code users can also run:\n` +
      `  claude mcp add send16 -s user -e SEND16_API_KEY=sk_live_xxx -- npx -y send16-mcp\n`,
    );
    process.exit(1);
  }

  process.stdout.write(`\nSend16 MCP install: ${targets.length} host(s)\n\n`);

  const serverConfig = {
    command: 'npx',
    args: ['-y', 'send16-mcp'],
    env: { SEND16_API_KEY: apiKey },
  };

  let installed = 0;
  let skipped = 0;
  for (const host of targets) {
    const cfg = readJson(host.configPath);
    const servers = (cfg[host.serversKey] as Record<string, unknown>) ?? {};
    const already = servers[SERVER_NAME];

    if (already && JSON.stringify(already) === JSON.stringify(serverConfig)) {
      process.stdout.write(`  • ${host.name}: already up-to-date\n`);
      skipped++;
      continue;
    }

    servers[SERVER_NAME] = serverConfig;
    cfg[host.serversKey] = servers;

    if (args.dryRun) {
      process.stdout.write(`  • ${host.name} (dry-run)\n`);
      process.stdout.write(`    path: ${host.configPath}\n`);
      process.stdout.write(`    would write: ${JSON.stringify(cfg, null, 2)}\n`);
    } else {
      mkdirSync(dirname(host.configPath), { recursive: true });
      writeFileSync(host.configPath, JSON.stringify(cfg, null, 2) + '\n');
      process.stdout.write(`  ✓ ${host.name}\n    ${host.configPath}\n`);
    }
    installed++;
  }

  process.stdout.write(`\nDone: ${installed} installed, ${skipped} already up-to-date.\n`);
  if (installed > 0 && !args.dryRun) {
    process.stdout.write(
      `\nNext: restart the host application(s) so they pick up the new MCP server.\n` +
      `Test it: ask the agent "list my Send16 domains". It should call the\n` +
      `mcp__send16__list_domains tool.\n\n`,
    );
  }
}
