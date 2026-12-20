/**
 * Shell completion generator derived directly from `COMMAND_CATALOG`:
 *   agentp completions bash | zsh | fish | powershell
 */
import { COMMAND_CATALOG } from '../catalog.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

export type CompletionShell = 'bash' | 'zsh' | 'fish' | 'powershell';

const GLOBAL_FLAGS = ['--json', '--local', '--url', '--token-file', '--verbose', '--version', '--help'];

function topLevelCommands(): string[] {
  const seen = new Set<string>();
  for (const c of COMMAND_CATALOG) {
    const first = c.path.split(' ')[0]!;
    seen.add(first);
  }
  return [...seen].sort();
}

function subCommandsByGroup(): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const c of COMMAND_CATALOG) {
    const parts = c.path.split(' ');
    if (parts.length === 2) {
      const list = map.get(parts[0]!) ?? [];
      list.push(parts[1]!);
      map.set(parts[0]!, list);
    }
  }
  return map;
}

export function generateCompletionScript(shell: CompletionShell): string {
  const top = topLevelCommands();
  const groups = subCommandsByGroup();

  if (shell === 'bash') {
    const groupCases = [...groups.entries()]
      .map(([g, subs]) => `      ${g}) COMPREPLY=( $(compgen -W "${subs.join(' ')}" -- "$cur") ); return 0 ;;`)
      .join('\n');
    return [
      '# bash completion for agentp (generated from src/cli/catalog.ts)',
      '_agentp_completions() {',
      '  local cur prev',
      '  cur="${COMP_WORDS[COMP_CWORD]}"',
      '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
      '  if [[ ${COMP_CWORD} -eq 1 ]]; then',
      `    COMPREPLY=( $(compgen -W "${top.join(' ')} ${GLOBAL_FLAGS.join(' ')}" -- "$cur") )`,
      '    return 0',
      '  fi',
      '  case "$prev" in',
      groupCases,
      '  esac',
      `  COMPREPLY=( $(compgen -W "${GLOBAL_FLAGS.join(' ')}" -- "$cur") )`,
      '}',
      'complete -F _agentp_completions agentp',
      '',
    ].join('\n');
  }

  if (shell === 'zsh') {
    const cmdItems = COMMAND_CATALOG.map((c) => `'${c.path}:${c.summary.replace(/'/g, '')}'`).join(' ');
    return [
      '#compdef agentp',
      '# zsh completion for agentp (generated from src/cli/catalog.ts)',
      '_agentp() {',
      `  local -a commands; commands=(${cmdItems})`,
      `  local -a flags; flags=(${GLOBAL_FLAGS.map((f) => `'${f}'`).join(' ')})`,
      '  _describe "command" commands',
      '  _describe "flag" flags',
      '}',
      'compdef _agentp agentp',
      '',
    ].join('\n');
  }

  if (shell === 'fish') {
    const lines = ['# fish completion for agentp (generated from src/cli/catalog.ts)'];
    for (const t of top) {
      lines.push(`complete -c agentp -n "__fish_use_subcommand" -a "${t}"`);
    }
    for (const [g, subs] of groups.entries()) {
      for (const s of subs) {
        lines.push(`complete -c agentp -n "__fish_seen_subcommand_from ${g}" -a "${s}"`);
      }
    }
    for (const f of GLOBAL_FLAGS) {
      lines.push(`complete -c agentp -l "${f.replace(/^--/, '')}"`);
    }
    lines.push('');
    return lines.join('\n');
  }

  // powershell
  const allWords = [...top, ...[...groups.values()].flat(), ...GLOBAL_FLAGS].map((w) => `'${w}'`).join(', ');
  return [
    '# PowerShell completion for agentp (generated from src/cli/catalog.ts)',
    'Register-ArgumentCompleter -Native -CommandName agentp -ScriptBlock {',
    '  param($wordToComplete, $commandAst, $cursorPosition)',
    `  $candidates = @(${allWords})`,
    '  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
    '    [System.Management.Automation.CompletionResult]::new($_, $_, "ParameterValue", $_)',
    '  }',
    '}',
    '',
  ].join('\n');
}

export const cmdCompletions: CommandHandler = async (ctx) => {
  const shellArg = (ctx.args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
  if (!['bash', 'zsh', 'fish', 'powershell'].includes(shellArg)) {
    throw new CliError(
      EXIT_CODE.USAGE_ERROR,
      'INVALID_SHELL',
      'Usage: agentp completions <bash|zsh|fish|powershell>'
    );
  }
  const script = generateCompletionScript(shellArg as CompletionShell);
  return {
    data: ctx.flags.json ? { shell: shellArg, script } : script,
    mode: 'local',
    human: script,
  };
};
