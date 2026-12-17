// Cross-platform shell/PowerShell command formatters for Bot MCP registration and Worker CLI.
import path from 'node:path'
import { resolveMcpNodeRuntime } from './runtime'

function psSingleQuote(raw: string): string {
  // PowerShell 5.1 treats ASCII ' and Unicode U+2018..U+201B as single-quote delimiters.
  return `'${raw.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
}

function escapePsNativeArg(raw: string): string {
  // Escape embedded double quotes for PowerShell 5.1 -> Win32 CommandLineToArgvW.
  // When raw contains whitespace, PowerShell wraps the native arg in outer "...",
  // so trailing backslashes must also be doubled to avoid escaping the closing quote.
  const escapedQuotes = raw.replace(/(\\*)"/g, '$1$1\\"')
  return /\s/.test(raw) ? escapedQuotes.replace(/(\\+)$/, '$1$1') : escapedQuotes
}

function posixSingleQuote(raw: string): string {
  // POSIX sh/bash/zsh: inside single quotes every char is literal except ASCII '.
  return `'${raw.replace(/'/g, `'\\''`)}'`
}

function posixOuterQuote(raw: string): string {
  // Wrap a single-quoted inner command for bash/zsh: use clean outer double quotes when there is
  // no '!' (avoiding interactive history expansion), otherwise fall back to POSIX single quotes.
  if (raw.includes('!')) return posixSingleQuote(raw)
  return `"${raw.replace(/([\\"$`])/g, '\\$1')}"`
}

function quoteMcpToken(raw: string): string {
  // Single-quoted segments keep $, `, \, ", spaces, and trailing \ literal in Orca's tokenizer
  // under both 'literal' (win32) and 'escape' (posix) modes with divergesFromShell=false;
  // embedded ASCII ' is spliced as double-quoted "'" (adjacent segments join into one token).
  return `'${raw.replace(/'/g, `'"'"'`)}'`
}

/**
 * Cross-platform command formatter for `orca bot tools add`.
 * Produces exact argv: [<command>, "--name", "bots-context-hub", "--bot", <botTarget>, "--environment", "local"].
 * - Both platforms emit single-quoted inner command tokens so Orca's second-layer tokenizer
 *   ('literal' on win32, 'escape' on posix) recovers exact [executable, script] with divergesFromShell=false.
 * - win32: PowerShell 5.1+ single-quoting + CommandLineToArgvW quote/trailing-backslash escaping.
 * - posix (linux/darwin): bash/zsh outer quoting (double quotes when no '!', else single quotes).
 */
function formatCliCommandToken(cliCommand: string | undefined, platform: NodeJS.Platform): string {
  const trimmed = cliCommand?.trim()
  if (!trimmed) return platform === 'linux' ? 'orca-ide' : 'orca'
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) return trimmed
  if (platform === 'win32') return `& ${psSingleQuote(trimmed)}`
  return posixSingleQuote(trimmed)
}

export function formatBotToolsAddCommand(
  mcpServerPath: string,
  botTarget: string,
  nodePath: string = resolveMcpNodeRuntime().executablePath,
  platform: NodeJS.Platform = process.platform,
  options?: { cliCommand?: string; env?: Record<string, string> }
): string {
  const envPrefix = options?.env && Object.keys(options.env).length > 0
    ? Object.entries(options.env)
      .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string')
      .map(([k, v]) => `${k}=${v}`)
      .join(' ') + ' '
    : ''
  const innerCmd = `${envPrefix}${quoteMcpToken(nodePath)} ${quoteMcpToken(mcpServerPath)}`
  const cliToken = formatCliCommandToken(options?.cliCommand, platform)
  if (platform === 'win32') {
    return `${cliToken} bot tools add ${psSingleQuote(escapePsNativeArg(innerCmd))} --name bots-context-hub --bot ${psSingleQuote(escapePsNativeArg(botTarget))} --environment local`
  }
  return `${cliToken} bot tools add ${posixOuterQuote(innerCmd)} --name bots-context-hub --bot ${posixSingleQuote(botTarget)} --environment local`
}

export function formatBotToolsReattachCommand(
  mcpServerPath: string,
  botTarget: string,
  nodePath: string = resolveMcpNodeRuntime().executablePath,
  platform: NodeJS.Platform = process.platform,
  options?: { cliCommand?: string; env?: Record<string, string> }
): string {
  const addCmd = formatBotToolsAddCommand(mcpServerPath, botTarget, nodePath, platform, options)
  const cliToken = formatCliCommandToken(options?.cliCommand, platform)
  if (platform === 'win32') {
    const rmCmd = `${cliToken} bot tools rm bots-context-hub --bot ${psSingleQuote(escapePsNativeArg(botTarget))} --environment local`
    return `${rmCmd}; if ($?) { ${addCmd} }`
  }
  const rmCmd = `${cliToken} bot tools rm bots-context-hub --bot ${posixSingleQuote(botTarget)} --environment local`
  return `${rmCmd} && ${addCmd}`
}

export function formatWorkerCli(
  node: string,
  serverOrCli: string,
  platform = process.platform,
  env?: Record<string, string>
): string {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const cli = /[\\/](?:cli|cli-shim)\.mjs$/i.test(serverOrCli)
    ? serverOrCli
    : paths.join(paths.dirname(serverOrCli), 'cli.mjs')
  const args = [cli, 'get', 'ctx://scope/key', '--section', '1']
  const electronPrefix = env?.ELECTRON_RUN_AS_NODE === '1'
    ? (windows ? `$env:ELECTRON_RUN_AS_NODE='1'; ` : 'ELECTRON_RUN_AS_NODE=1 ')
    : ''
  if (windows) {
    const quotedArgs = args.map((arg) => psSingleQuote(escapePsNativeArg(arg)))
    return `${electronPrefix}& ${psSingleQuote(node)} ${quotedArgs.join(' ')}`
  }
  return `${electronPrefix}${[node, ...args].map(posixSingleQuote).join(' ')}`
}
