// WARDEN-2242: the first consumer of a chat's persisted `restoreCmd`
// (WARDEN-2236). A plain-shell chat whose tmux session was lost is respawned
// into a yes/no prompt instead of a bare shell: restore ASKS, it never runs the
// command unasked. Warden does not parse or interpret the string — it is handed
// to the user's own shell only if the user types y.
//
// The restoreCmd travels ONLY as a positional parameter ($1) of a fixed script,
// never interpolated into the script text, so quotes, `$()`, `;` and `&&` in it
// cannot alter the script. On a remote host `buildRunCommand` shellQuotes every
// argv element, so the same argv is safe over ssh.
//
// y / Y / yes runs "$1" in the user's INTERACTIVE shell (`$SHELL -i -c`), so
// rc-file PATH entries such as ~/.local/bin/claude are visible — the same reason
// resolveClaudeCmd exists. Whatever the answer, and whatever the command does,
// the script ends in `exec "${SHELL:-sh}"`, leaving an ordinary shell.
export const RESTORE_PROMPT_SCRIPT = [
  'printf \'This chat was running:\\n  %s\\nRun it? [y/N] \' "$1"',
  'IFS= read -r answer',
  'case "$answer" in',
  '  [yY]|[yY][eE][sS]) "${SHELL:-sh}" -i -c "$1" ;;',
  'esac',
  'exec "${SHELL:-sh}"',
].join('\n');

// Pure: the argv tmux launches in place of the default shell. argv[4] is the
// restoreCmd, verbatim.
export function buildRestorePromptArgv(restoreCmd) {
  return ['sh', '-c', RESTORE_PROMPT_SCRIPT, 'warden-restore', restoreCmd];
}
