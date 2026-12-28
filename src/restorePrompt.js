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
//
// WARDEN-2276: `tmux new-session -c <dir>` with a missing directory does NOT
// fail — the pane starts in the home directory and tmux exits 0. So the chat's
// recorded folder ($2, optional) is checked here: when it is set but no longer a
// directory, the prompt says so and names where the shell actually started,
// before asking. $2 is a positional parameter like $1, never script text.
//
// WARDEN-2315: a chat whose folder was never recorded ($2 empty or absent) gets
// the sibling notice instead of silence — the shell landed in the home
// directory and the user would otherwise believe it was restored in place.
// The check branches on emptiness FIRST: `[ ! -d "" ]` is true, so testing
// directory-ness alone would claim an unrecorded folder is "gone".
export const RESTORE_PROMPT_SCRIPT = [
  'if [ -z "$2" ]; then printf \'No folder was recorded for this chat.\\nThis shell started in:\\n  %s\\n\' "$(pwd)"',
  'elif [ ! -d "$2" ]; then printf \'Its folder is gone:\\n  %s\\nThis shell started in:\\n  %s\\n\' "$2" "$(pwd)"; fi',
  'printf \'This chat was running:\\n  %s\\nRun it? [y/N] \' "$1"',
  'IFS= read -r answer',
  'case "$answer" in',
  '  [yY]|[yY][eE][sS]) "${SHELL:-sh}" -i -c "$1" ;;',
  'esac',
  'exec "${SHELL:-sh}"',
].join('\n');

// Pure: the argv tmux launches in place of the default shell. argv[4] is the
// restoreCmd, verbatim; argv[5] (only when a non-empty cwd is given) is the
// chat's recorded folder, verbatim. Records without a cwd get the five-element
// argv; the script then says no folder was recorded (WARDEN-2315).
export function buildRestorePromptArgv(restoreCmd, cwd) {
  const argv = ['sh', '-c', RESTORE_PROMPT_SCRIPT, 'warden-restore', restoreCmd];
  if (typeof cwd === 'string' && cwd) argv.push(cwd);
  return argv;
}

// WARDEN-2293: the notice-only sibling of the prompt above, for a plain-shell
// chat (cmd '') that has a recorded folder but NO restoreCmd. Same hazard
// (WARDEN-2276): `tmux new-session -c <missing dir>` exits 0 and the shell lands
// in the home directory, so the user would believe it was restored in place.
// The folder travels as positional $1, never script text. No prompt and no
// stdin read: it prints the notice only when $1 is empty or not a directory, then
// ends in an ordinary shell, exactly as the prompt script does.
//
// WARDEN-2315: an empty $1 (the folder was never recorded) prints "No folder was
// recorded for this chat." plus where the shell started. Emptiness is checked
// before directory-ness, since `[ ! -d "" ]` is true and would say "gone".
export const FOLDER_NOTICE_SCRIPT = [
  'if [ -z "$1" ]; then printf \'No folder was recorded for this chat.\\nThis shell started in:\\n  %s\\n\' "$(pwd)"',
  'elif [ ! -d "$1" ]; then printf \'Its folder is gone:\\n  %s\\nThis shell started in:\\n  %s\\n\' "$1" "$(pwd)"; fi',
  'exec "${SHELL:-sh}"',
].join('\n');

// Pure: argv[4] is the recorded folder, verbatim ('' when none was recorded).
// null only for a non-string cwd, which is not a real record shape — the caller
// then boots the default shell.
export function buildFolderNoticeArgv(cwd) {
  if (typeof cwd !== 'string') return null;
  return ['sh', '-c', FOLDER_NOTICE_SCRIPT, 'warden-restore', cwd];
}

// WARDEN-2302: the own-command sibling. A chat with its OWN command (a `claude`
// chat made by /api/spawn or /api/resume) whose saved folder is gone would be
// started by tmux in the home directory with no notice (same WARDEN-2276
// hazard), so the user believes the agent is back in the repo. Positional
// parameters: $1 the recorded folder, $2 the command as the user typed it (for
// display only), $3.. the command argv. Nothing is ever script text.
// Healthy path (folder exists): no prompt, `exec "$@"` runs the program exactly
// as it would have run unwrapped. Missing folder: say so, ask, and run the
// program only on y/yes; anything else ends in an ordinary shell. An exec of a
// missing binary kills the session, so the caller's hasSession check still
// reports "failed to start".
export const OWN_CMD_SCRIPT = [
  'if [ -n "$1" ] && [ ! -d "$1" ]; then',
  '  printf \'Its folder is gone:\\n  %s\\nThis shell started in:\\n  %s\\n\' "$1" "$(pwd)"',
  '  printf \'This chat was running:\\n  %s\\nRun it here instead? [y/N] \' "$2"',
  '  IFS= read -r answer',
  '  case "$answer" in',
  '    [yY]|[yY][eE][sS]) shift 2; exec "$@" ;;',
  '  esac',
  '  exec "${SHELL:-sh}"',
  'fi',
  'shift 2',
  'exec "$@"',
].join('\n');

// Pure: null when there is no folder to check (empty or non-string cwd) or no
// command to run (empty or non-array argv) — the caller then spawns unwrapped.
export function buildOwnCmdArgv(cwd, cmdArgv, display) {
  if (typeof cwd !== 'string' || !cwd) return null;
  if (!Array.isArray(cmdArgv) || cmdArgv.length === 0) return null;
  return ['sh', '-c', OWN_CMD_SCRIPT, 'warden-restore', cwd, typeof display === 'string' ? display : cmdArgv.join(' '), ...cmdArgv];
}

// WARDEN-2319 (roadmap WARDEN-2231 "Closed is not dead"): a LOCAL chat with its
// own command (`claude`, ...) that ends with exit status 0 was closed on purpose
// (the user typed /exit); a crash (non-zero / signal) or a dying tmux server was
// not. tmux's session-closed hook cannot tell these apart for a cmd chat (it
// fires on any end inside a living server), so the command's own exit status is
// the signal: the program runs as a CHILD (never `exec`) and the wrapper appends
// the session name to the closed-sessions marker only when `$?` is 0. A tmux
// server dying (or kill-session) kills the wrapper before the append, so those
// stay restorable by construction. Positional parameters: $1 the marker path,
// $2 the session name, $3.. the command argv. Nothing is ever script text.
export const CLEAN_EXIT_SCRIPT = [
  'marker=$1; session=$2; shift 2',
  '"$@"',
  'rc=$?',
  '[ "$rc" -eq 0 ] && printf \'%s\\n\' "$session" >> "$marker"',
  'exit "$rc"',
].join('\n');

// Pure: null when any input is unusable (the caller then runs the command
// unwrapped). The result is itself a runnable argv, so it composes as the
// "program" of buildOwnCmdArgv: the WARDEN-2302 missing-folder prompt still ends
// an answer of n in an ordinary shell that never reaches this wrapper.
export function buildCleanExitArgv(marker, session, cmdArgv) {
  if (typeof marker !== 'string' || !marker || typeof session !== 'string' || !session) return null;
  if (!Array.isArray(cmdArgv) || cmdArgv.length === 0) return null;
  return ['sh', '-c', CLEAN_EXIT_SCRIPT, 'warden-restore', marker, session, ...cmdArgv];
}
