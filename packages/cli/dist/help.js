const screens = new Map([
    [
        '',
        `Mnemonik is the memory and continuity layer for AI coding agents: it keeps
them grounded while they work, through long tasks and context compression,
and across sessions, tools, machines, agents, and teams. It quietly carries
forward the codebase's history, decisions, conventions, and accumulated
experience, giving every agent the context to act as part of an ongoing body
of work rather than as an intelligence encountering it for the first time.

Usage: mnemonik <command> [options]

Commands
  install                     Set up Mnemonik on this machine.
  status                      Show whether Mnemonik is working here.
  add <folder>                Start indexing a project folder.
  remove <folder>             Stop indexing a project folder.
  connect <tool>              Sign a coding tool in to Mnemonik.
  project <subcommand>        Manage the project in a folder.
  update                      Update Mnemonik on this machine.
  repair                      Re-apply the installation on this machine.
  doctor                      Check this machine and explain any problem.
  uninstall                   Remove Mnemonik from this machine.
  auth <subcommand>           Sign in, sign out, or see what is signed in.
  logout                      Sign this machine out.

Run mnemonik <command> --help for that command's arguments and options.

Example
  mnemonik install

Global options
  --json                      Print machine-readable output and never ask.
  --non-interactive           Never ask; fail instead when an answer is needed.
  --no-browser                Print sign-in links instead of opening a browser.
  --help                      Show help for a command. Changes nothing.
  --version                   Print the installed version.

Exit codes
  0  done        1  failed        2  wrong usage
  3  something on this machine or your account needs attention
  130  cancelled
`,
    ],
    [
        'install',
        `Set up Mnemonik on this machine: sign in, connect your coding tools, choose
the project folders to index, and start background indexing. Asks before
each step unless you pass the consent options below.

Usage: mnemonik install [options]

Options
  --hosts <list>              Coding tools to connect: claude-code, codex,
                              cursor, antigravity, hermes. Default: every one
                              found on this machine.
  --components <list>         Set up only these parts: hooks, mcp, scanner,
                              companion. Default: hooks, mcp and scanner.
                              companion is Mnemonik Companion for Hermes
                              Agent, on plans that include it.
  --scan-roots <list>         Project folders to index, comma separated.
  --exclusions <list>         Folders inside those to skip, comma separated.
  --without-scanner           Connect coding tools only; do not index anything.
  --accept-indexing           Agree to index the folders in --scan-roots.
  --accept-limited            Agree to a limited setup with no indexing.
  --apply                     Make the changes. Required with --non-interactive.
  --dry-run                   Show what would happen and change nothing.
  --no-browser                Print the sign-in link instead of opening it.
  --retry                     When a wait runs out, wait once more.
  --skip                      When a wait runs out, carry on without it.

With --non-interactive or --json, pass --apply, --hosts, --scan-roots and
either --accept-indexing or --accept-limited, or the command stops with exit 3
and names the question to ask.

Example
  mnemonik install --non-interactive --apply --accept-indexing \\
    --hosts claude-code,codex --scan-roots ~/projects/app,~/projects/site
`,
    ],
    [
        'status',
        `Show whether Mnemonik is installed and working on this machine, which
coding tools are connected, and which folders are indexed. Works signed out.
When signed in, it updates this machine's status in your account so the
console shows it.

Usage: mnemonik status [--json]

Example
  mnemonik status
`,
    ],
    [
        'add',
        `Start indexing a project folder. Connects the folder to a project in your
account (creating one if the folder has none), writes a .mnemonik.json file
in it, and adds it to background indexing. Asks first unless you pass the
options below. The folder must be a project's top folder, not a folder
inside one.

Usage: mnemonik add <folder> [options]

Arguments
  <folder>                    The project folder. Required.

Options
  --accept-indexing           Agree to index this folder without being asked.
  --apply                     Make the change. Required with --non-interactive.

Example
  mnemonik add ~/projects/app
`,
    ],
    [
        'remove',
        `Stop indexing a project folder. The project and its memories stay in your
account; only this machine stops sending it. Asks first.

Usage: mnemonik remove <folder> [--apply]

Arguments
  <folder>                    The project folder. Required.

Options
  --apply                     Stop without being asked. Required with
                              --non-interactive or --json.
  --accept-indexing           Accept the updated indexing terms for the folders
                              that stay. Only when remove asks for it.

Example
  mnemonik remove ~/projects/old-site
`,
    ],
    [
        'connect',
        `Sign a coding tool in to Mnemonik. For Codex and Hermes Agent, prints one
link; open it in any browser, approve, and the tool on this machine is signed
in, including over SSH. For the others, prints the steps to sign in inside the
coding tool.

Usage: mnemonik connect <tool>

Arguments
  <tool>                      claude-code, codex, cursor, antigravity or
                              hermes. Required.

Example
  mnemonik connect codex
`,
    ],
    [
        'project',
        `Manage the project a folder belongs to. A folder is a project when it has a
.mnemonik.json file; add, install and project init create one.

Usage: mnemonik project <subcommand> [options]

Subcommands
  status [path]               Show which project this folder belongs to.
  init [path]                 Use a matching project or create one immediately.
  link <project-id> [path]    Make this folder belong to an existing project.
  setup [path]                Review the match or proposed new project before
                              connecting this folder.
  delete [id or name]         Delete a project and everything in it.
  ensure                      For agents: connect this folder, creating a
                              project if needed, and print the result.

Run mnemonik project <subcommand> --help for details.

Example
  mnemonik project status
`,
    ],
    [
        'project status',
        `Show which project this folder belongs to, from its .mnemonik.json file and
your account. Changes nothing.

Usage: mnemonik project status [path]

Arguments
  [path]                      The folder to check. Default: current folder.

Example
  mnemonik project status
`,
    ],
    [
        'project init',
        `Connect this folder to a matching project and write .mnemonik.json.
If no project matches, init creates one without asking. To review the
choice first, run mnemonik project setup.

Usage: mnemonik project init [path] [options]

Arguments
  [path]                      Make the project in exactly this folder, even
                              inside another project. Without a path: the
                              project the current folder belongs to.

Options
  --apply                     Make the change. Required with --non-interactive.
  --owner <owner>             For a new project, use personal or team:<team-id>.

Example
  mnemonik project init --apply
`,
    ],
    [
        'project link',
        `Make this folder belong to an existing project, for example after cloning a
repository on a new machine. Rewrites the folder's .mnemonik.json file.

Usage: mnemonik project link <project-id> [path] [options]

Arguments
  <project-id>                The project to link to. Required.
  [path]                      Link exactly this folder, even inside another
                              project. Without a path: the project the
                              current folder belongs to.

Options
  --apply                     Make the change. Required with --non-interactive.
  --replace                   Replace a .mnemonik.json that names another
                              project.
  --confirm-mismatch          Link even if the folder's Git remote is not the
                              one the project was set up with.

Example
  mnemonik project link <project-id> ~/projects/app --apply
`,
    ],
    [
        'project setup',
        `Review which project matches this folder or see if a new one would be
created. In an interactive session, answer yes to connect the folder.

Usage: mnemonik project setup [path] [options]

Arguments
  [path]                      Set up exactly this folder, even inside another
                              project. Without a path: the project the
                              current folder belongs to.

Options
  --owner <owner>             For a new project, use personal or team:<team-id>.
  --apply                     Make the changes. Required with
                              --non-interactive or --json.
  --cancel                    Cancel a setup that is waiting for an answer,
                              so the next one starts fresh.

Example
  mnemonik project setup ~/projects/app
`,
    ],
    [
        'project delete',
        `Delete a project: its memories, code index and summaries, for everyone.
This cannot be undone. Only the project's owner can delete it. The folder
and its .mnemonik.json file stay on disk; the folder leaves background
indexing on this machine. Asks you to type the project's name unless you
pass --confirm.

Usage: mnemonik project delete [id or name] [options]

Arguments
  [id or name]                The project to delete. Default: the project
                              this folder belongs to.

Options
  --confirm "<name>"          Skip the question by giving the project's name.
                              Required with --non-interactive or --json.

Example
  mnemonik project delete "Old Site" --confirm "Old Site"
`,
    ],
    [
        'project ensure',
        `For agents. Connect the current folder to a project, creating one in your
account if the folder has none, and print the result as JSON. Never asks.

Usage: mnemonik project ensure

Example
  mnemonik project ensure
`,
    ],
    [
        'update',
        `Update Mnemonik on this machine: the mnemonik command, the coding tool hooks,
and background indexing if it is installed. Restarts background indexing
when its software changes. Safe to run while a coding tool is open.

If background indexing needs you to approve an updated notice, update opens
the approval in your browser (or prints its link) and finishes once you
approve.

Usage: mnemonik update [options]

Options
  --host <tool>               Update one coding tool's hooks only:
                              claude-code, codex, cursor, antigravity, hermes.
  --component scanner         Update background indexing only.
  --automatic                 Print nothing. Used by scheduled updates.

Example
  mnemonik update
`,
    ],
    [
        'repair',
        `Re-apply the installation recorded on this machine: the mnemonik command and
each coding tool's connection and hooks. Use it when status or doctor
reports something missing.

Usage: mnemonik repair [options]

Options
  --host <tool>               Repair one coding tool only: claude-code, codex,
                              cursor, antigravity, hermes.
  --component <name>          Repair one part only: hooks, mcp, companion.
  --apply                     Also switch Codex's hooks back on if Codex has
                              them turned off. Only when repair asks for it.

Example
  mnemonik repair
`,
    ],
    [
        'doctor',
        `Check this machine and explain any problem in plain words: Node version,
file permissions, the installed files, the coding tool connections and
background indexing. Changes nothing and sends nothing.

Usage: mnemonik doctor [--json]

Example
  mnemonik doctor
`,
    ],
    [
        'uninstall',
        `Remove Mnemonik from this machine: coding tool connections and hooks,
background indexing, and the mnemonik command. Your account, your projects'
memories and your consent records are kept; sign in again on any machine to
continue. Asks first unless you pass --confirm.

Usage: mnemonik uninstall [options]

Options
  --host <tool>               Disconnect one coding tool only.
  --component scanner         Remove background indexing only, and withdraw
                              your indexing consent for this machine. Asks first.
  --confirm                   Skip the question. Required with --non-interactive.

Example
  mnemonik uninstall --confirm
`,
    ],
    [
        'auth',
        `Sign this machine in or out, and see which coding tools are signed in.

Usage: mnemonik auth <subcommand> [options]

Subcommands
  login                       Sign this machine in to your account.
  renew                       Sign this computer in again, even if it looks signed in.
  status [--host <tool>]      Show what is signed in and since when.
  logout [--host <tool>]      Sign out this machine, or one coding tool.

Run mnemonik auth <subcommand> --help for details.

Example
  mnemonik auth status
`,
    ],
    [
        'auth login',
        `Sign this machine in to your Mnemonik account. Prints a link and a code;
approve in any browser. Already signed in? Shows who.

Usage: mnemonik auth login [options]

Options
  --no-browser                Print the link instead of opening it.
  --reopen-install            Continue an installation this account started
                              and did not finish.

Example
  mnemonik auth login --no-browser
`,
    ],
    [
        'auth renew',
        `Renew this computer's sign-in to Mnemonik: signs in again even if it looks signed in.
Sign this machine in to your Mnemonik account. Prints a link and a code;
approve in any browser.

Usage: mnemonik auth renew [options]

Options
  --no-browser                Print the link instead of opening it.
  --reopen-install            Continue an installation this account started
                              and did not finish.

Example
  mnemonik auth renew --no-browser
`,
    ],
    [
        'auth status',
        `Show what is signed in from this machine: the account, and each coding
tool's sign-in with when it was created and last used. Changes nothing.

Usage: mnemonik auth status [--host <tool>]

Options
  --host <tool>               One coding tool only: claude-code, codex, cursor,
                              antigravity, hermes.

Example
  mnemonik auth status
`,
    ],
    [
        'auth logout',
        `Sign out. With no options, signs this machine's mnemonik command out and
leaves coding tools as they are. With --host, signs one coding tool out of
your account so it must sign in again. Asks first unless you pass --confirm.

Usage: mnemonik auth logout [--host <tool>] [--confirm]

Options
  --host <tool>               Sign out one coding tool: claude-code, codex,
                              cursor, antigravity, hermes.
  --component scanner         Revoke background indexing's access to your
                              account. Indexing stops on its next upload.
  --confirm                   Skip the question.

Example
  mnemonik auth logout --host codex --confirm
`,
    ],
    [
        'logout',
        `Sign this machine's mnemonik command out. Coding tools stay signed in. Same
as mnemonik auth logout with no options.

Usage: mnemonik logout

Example
  mnemonik logout
`,
    ],
    [
        'scanner',
        `Control background indexing on this machine. Most people never need these;
install, status, update and repair handle indexing for you.

Usage: mnemonik scanner <subcommand> [options]

Subcommands
  status                      Show whether indexing is running and what it covers.
  start                       Start indexing if it is stopped.
  stop                        Stop indexing until the next start or restart.
  pause                       Pause indexing while it stays running.
  resume                      Resume paused indexing.
  enable                      Set indexing up again from scratch.
  uninstall                   Remove background indexing from this machine.
  export-preview --out <file> Write what indexing would send, for you to read.

Run mnemonik scanner <subcommand> --help for details.

Example
  mnemonik scanner status
`,
    ],
    [
        'scanner enable',
        `Set background indexing up from scratch: choose folders, record your
consent, and install and start the indexing service. install does this for
you; use enable only after uninstall.

Usage: mnemonik scanner enable [options]

Options
  --scan-roots <list>         Project folders to index, comma separated.
  --exclusions <list>         Folders inside those to skip.
  --accept-indexing           Agree to index those folders.
  --apply                     Make the changes.
  --retry                     If indexing does not start in time, wait once
                              more.
  --skip                      If indexing does not start in time, stop waiting.

With --non-interactive or --json, --accept-indexing and --apply are
required. Without --scan-roots, --apply keeps the folders you already
approved.

Example
  mnemonik scanner enable --scan-roots ~/projects --accept-indexing --apply
`,
    ],
    [
        'scanner start',
        `Start background indexing if it is stopped. Says so if it is already
running.

Usage: mnemonik scanner start [options]

Options
  --retry                     If indexing does not start in time, wait once
                              more.
  --skip                      If indexing does not start in time, stop waiting.

Example
  mnemonik scanner start
`,
    ],
    [
        'scanner stop',
        `Stop background indexing. It starts again when this machine restarts.

Usage: mnemonik scanner stop [--json]

Example
  mnemonik scanner stop
`,
    ],
    [
        'scanner pause',
        `Pause indexing while the service keeps running. Nothing is sent until you
run resume.

Usage: mnemonik scanner pause [--json]

Example
  mnemonik scanner pause
`,
    ],
    [
        'scanner resume',
        `Resume paused indexing.

Usage: mnemonik scanner resume [--json]

Example
  mnemonik scanner resume
`,
    ],
    [
        'scanner status',
        `Show whether background indexing is running, which folders it covers, and
when each was last sent. Changes nothing.

Usage: mnemonik scanner status [--json]

Example
  mnemonik scanner status
`,
    ],
    [
        'scanner uninstall',
        `Stop background indexing and remove it from this machine, and withdraw your
indexing consent for it. Asks first; with --non-interactive or --json pass
--confirm. Run mnemonik scanner enable to set it up again.

Usage: mnemonik scanner uninstall [--confirm] [--json]

Options
  --confirm                   Remove without being asked. Required with
                              --non-interactive or --json.

Example
  mnemonik scanner uninstall
`,
    ],
    [
        'scanner export-preview',
        `Write to a file exactly what background indexing would send for its
folders, so you can read it before anything leaves this machine. Sends
nothing.

Usage: mnemonik scanner export-preview --out <file>

Options
  --out <file>                Where to write the preview. Required.

Example
  mnemonik scanner export-preview --out ~/mnemonik-preview.json
`,
    ],
    [
        'roots',
        `Older names for add and remove, plus a list of the indexed folders.

Usage: mnemonik roots <subcommand> [folder]

Subcommands
  add <folder>                Same as mnemonik add <folder>.
  remove <folder>             Same as mnemonik remove <folder>.
  list                        Show the folders being indexed. Changes nothing.

Options
  --accept-indexing           Accept the updated indexing terms for the folders
                              that stay. Only when remove asks for it.

Example
  mnemonik roots list
`,
    ],
    [
        'data delete',
        `Delete everything background indexing has sent for one project from your
account, and confirm the count is zero. The project and its memories stay.
Asks first.

Usage: mnemonik data delete --project <id> [--confirm]

Options
  --project <id>              The project. Required.
  --confirm                   Delete without being asked. Required with
                              --non-interactive or --json.

Example
  mnemonik data delete --project <project-id>
`,
    ],
    [
        'diagnostics',
        `Prepare and send a diagnostics bundle when support asks for one. preview
writes the bundle to a file for you to read first; send uploads it.

Usage: mnemonik diagnostics preview [--out <file>]
       mnemonik diagnostics send <bundle-id>

Options
  --out <file>                Where preview writes the bundle.

Arguments
  <bundle-id>                 The id preview printed, once you have read
                              the file and want support to have it.

Example
  mnemonik diagnostics preview
`,
    ],
    [
        'hooks',
        `See what the coding tool hooks on this machine received and answered.

Usage: mnemonik hooks log [options]

Subcommands
  log                         Show recent hook runs, newest last.

Run mnemonik hooks log --help for details.

Example
  mnemonik hooks log
`,
    ],
    [
        'hooks log',
        `Show recent hook runs on this machine, newest last: when each ran, the
coding tool, the event, what the hook answered, how long it took and each
call it made to Mnemonik. A run marked UNFINISHED started but never ended,
usually because the coding tool stopped it. Reads only this machine's hook
trace; changes nothing and sends nothing. The trace keeps event names, ids,
field names and sizes, never prompts, tool input or output, or file contents.

Usage: mnemonik hooks log [options]

Options
  --host <tool>               One coding tool only: claude-code, codex, cursor,
                              antigravity, hermes.
  --last <n>                  How many runs to show. Default: 20.
  --follow                    Keep watching and show each run as it ends.
                              Press Ctrl-C to stop.
  --json                      Print each run's full trace records.

Set MNEMONIK_HOOK_TRACE=off where the coding tool runs to stop recording.

Example
  mnemonik hooks log --host cursor --last 50
`,
    ],
    [
        'identity migrate',
        `Bring older .mnemonik.json files up to the current format. Reports by
default and changes nothing; --backup saves copies; --apply rewrites them;
--verify checks the result; --rollback restores a saved run.

Usage: mnemonik identity migrate [paths...] [options]

Arguments
  [paths...]                  Extra folders to check, on top of the projects
                              your coding tools already know about. Only with
                              --report and --backup.

Options
  --report                    List what would change. The default.
  --backup                    Save a copy of each file before changing it.
  --apply                     Rewrite the files.
  --verify                    Check that rewritten files are correct.
  --rollback <run-id>         Restore the copies saved by an earlier --backup.

Example
  mnemonik identity migrate --report
`,
    ],
]);
const groupsWithSubcommandHelp = new Set(['auth', 'hooks', 'project', 'scanner']);
const sharedGroupScreens = new Map([
    ['diagnostics', new Set(['preview', 'send'])],
    ['roots', new Set(['add', 'remove', 'list'])],
]);
export function helpScreen(positionals) {
    if (!positionals.length)
        return screens.get('');
    const [command, subcommand] = positionals;
    if (groupsWithSubcommandHelp.has(command ?? '') && subcommand)
        return screens.get(`${command} ${subcommand}`);
    const sharedSubcommands = sharedGroupScreens.get(command ?? '');
    if (sharedSubcommands && subcommand)
        return sharedSubcommands.has(subcommand) ? screens.get(command ?? '') : undefined;
    if ((command === 'data' || command === 'identity') && subcommand)
        return screens.get(`${command} ${subcommand}`);
    return screens.get(command ?? '');
}
//# sourceMappingURL=help.js.map