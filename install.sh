#!/bin/sh
# Toolroll, in one command (macOS and Linux):
#
#   curl -fsSL https://raw.githubusercontent.com/ap9000/toolroll/main/install.sh | sh
#
# It checks everything it needs first (Node.js 22.20 or newer, git 2.41 or newer,
# and on Linux the sandbox tools); if anything is missing, it lists all of it with
# the commands that install it, and stops. Then it installs
# the `toolroll` command with npm (`standing-orders`, the older name, still
# works), and opens it in this terminal on the repository you run it in.
# Outside one, it says how to start it in a project instead. Nothing runs as
# root, and nothing is installed but the one npm package. Settings:
#   SO_PROJECTS=/path/to/projects   start it with this folder of repositories (default: the repository you're in)
#   SO_VERSION=0.5.0                a particular release (default: the latest)
#   SO_NO_START=1                   install only; it prints the command that starts it
set -eu

say() { printf '%s\n' "$*"; }
stop() { printf '\nToolroll: %s\n' "$*" >&2; exit 1; }

os=$(uname -s)
case "$os" in
  Darwin) ;;
  Linux)
    # Toolroll's sandbox ships for 64-bit Linux only (x86_64, aarch64): said before anything is installed.
    case "$(uname -m 2>/dev/null)" in
      armv6l|armv7l|armhf|i386|i686) stop "this computer is 32-bit ($(uname -m)). Toolroll runs agents in a sandbox only on 64-bit Linux (x86_64 or aarch64): on a Raspberry Pi, install a 64-bit OS." ;;
    esac ;;
  *) stop "this installer is for macOS and Linux. Windows isn't supported: Toolroll can't run agents in a sandbox there. Use WSL 2 (Ubuntu) instead." ;;
esac

# Everything it needs is checked before anything is installed, and whatever is missing is said once: one list, one
# block of commands that installs all of it, then it stops (not once for Node, again for git, again for the sandbox).
needs="" # what is missing, one "  - …" line each
hows=""  # how to get each, one line each
pkgs=""  # what the distribution's packages install, in one apt (and dnf) line: git, the sandbox tools
count=0
need() { needs="$needs
  - $1"; count=$((count + 1)); }
how() { hows="$hows
  $1"; }

# How to get a new enough Node, said the same way whether none was found or it is too old. On Linux, the
# distribution's own nodejs package is usually older than 22 (Ubuntu 24.04's is 18), so it points at nvm or NodeSource.
if [ "$os" = "Linux" ]; then
  node_how="install it from https://nodejs.org/en/download (choose nvm: \`nvm install 22\`), or from NodeSource (https://github.com/nodesource/distributions); \`apt install nodejs\` is usually too old"
else
  node_how="install it from https://nodejs.org/en/download, or with \`brew install node\`"
fi
sqlite_warn=""
if ! command -v node >/dev/null 2>&1; then
  need "Node.js 22.20 or newer (none was found)"
  how "Node.js: $node_how"
else
  version=$(node -p 'process.versions.node')
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  # Warn (never refuse) when this Node's SQLite lacks the WAL-reset fix (3.51.3, or 3.50.7 / 3.44.6;
  # src/engine-sqlite-floor.ts). A distribution's own nodejs often links the system's SQLite instead,
  # so the version Node reports is the one that counts.
  sqlite=$(node -p 'process.versions.sqlite' 2>/dev/null) || sqlite=""
  smajor=${sqlite%%.*}
  srest=${sqlite#*.}
  sminor=${srest%%.*}
  spatch=${srest#*.}
  spatch=${spatch%%.*}
  sqlite_ok=no
  case "$smajor.$sminor.$spatch" in
    *[!0-9.]*|.*|*..*|*.) ;;
    *) if [ "$smajor" -gt 3 ] || { [ "$smajor" -eq 3 ] && { [ "$sminor" -gt 51 ] || { [ "$sminor" -eq 51 ] && [ "$spatch" -ge 3 ]; } \
         || { [ "$sminor" -eq 50 ] && [ "$spatch" -ge 7 ]; } || { [ "$sminor" -eq 44 ] && [ "$spatch" -ge 6 ]; }; }; }; then sqlite_ok=yes; fi ;;
  esac
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 20 ]; }; then
    need "Node.js 22.20 or newer (this computer has $version)"
    how "Node.js: $node_how"
  else
    if [ "$sqlite_ok" != "yes" ]; then
      sqlite_warn="${sqlite:-of an unknown version}"
    fi
    if ! command -v npm >/dev/null 2>&1; then
      need "npm, which comes with Node.js"
      how "npm: install Node.js again from https://nodejs.org/en/download"
    fi
  fi
fi

# git 2.41 or newer. A missing one comes from the distribution (or Apple's Command Line Tools); an older one needs a
# newer source, because the distribution's own is the old one (Ubuntu 22.04's is 2.34, Debian 12's 2.39).
if ! command -v git >/dev/null 2>&1; then
  need "git 2.41 or newer (none was found)"
  if [ "$os" = "Linux" ]; then pkgs="$pkgs git"
  else how "git: \`xcode-select --install\` (or \`brew install git\`)"; fi
else
  # "git version 2.39.5 (Apple Git-154)" -> 2 39. A version it can't read is not refused here.
  gitv=$(git --version 2>/dev/null | sed -n 's/^git version \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
  if [ -n "$gitv" ]; then
    gmajor=${gitv% *}
    gminor=${gitv#* }
    if [ "$gmajor" -lt 2 ] || { [ "$gmajor" -eq 2 ] && [ "$gminor" -lt 41 ]; }; then
      need "git 2.41 or newer (this computer has $gmajor.$gminor)"
      # The same words as src/git-floor.ts newerGitHow (src/install-sh.test.ts holds them to it).
      if [ "$os" = "Linux" ]; then
        how "git: get one from https://git-scm.com/downloads/linux (Ubuntu: \`sudo add-apt-repository ppa:git-core/ppa && sudo apt update && sudo apt install git\`)"
      else
        how "git: \`brew install git\`, or update Xcode's Command Line Tools in Software Update"
      fi
    fi
  fi
fi

# Distribution packages are installed with this computer's own package manager (the same lines as
# src/linux-packages.ts), with sudo only when not already root; with none of these found, every manager's line.
if [ "$(id -u 2>/dev/null)" = "0" ]; then sudo=""; else sudo="sudo "; fi
pm=""
for one in apt-get:apt dnf:dnf zypper:zypper pacman:pacman apk:apk; do
  if command -v "${one%%:*}" >/dev/null 2>&1; then pm="${one#*:}"; break; fi
done
install_line() { # <manager> <package>...: one line ("which" is debianutils on Debian and Ubuntu)
  m="$1"; shift; names=""
  for p in "$@"; do if [ "$m" = apt ] && [ "$p" = which ]; then p=debianutils; fi; names="$names $p"; done
  case "$m" in
    apt) printf '%sapt update && %sapt install%s' "$sudo" "$sudo" "$names" ;;
    dnf) printf '%sdnf install%s' "$sudo" "$names" ;;
    zypper) printf '%szypper install%s' "$sudo" "$names" ;;
    pacman) printf '%spacman -S --needed%s' "$sudo" "$names" ;;
    apk) printf '%sapk add%s' "$sudo" "$names" ;;
  esac
}
# <package>...: `how` (or `say`) this computer's line, or each manager's named by its distributions.
install_lines() {
  tell="$1"; shift
  if [ -n "$pm" ]; then "$tell" "$(install_line "$pm" "$@")"; return; fi
  for m in apt:"Debian, Ubuntu" dnf:Fedora zypper:openSUSE pacman:Arch apk:Alpine; do
    "$tell" "$(install_line "${m%%:*}" "$@") (${m#*:})"
  done
}

# On Linux, agents run in a sandbox that needs these programs, each <command>:<package> (the same list as
# LINUX_SANDBOX_TOOLS in src/sandbox-runtime.ts; src/sandbox-runtime.test.ts keeps the two the same). Toolroll starts
# only once they are all there, so they are one of the things it needs first, unless it is only installed
# (SO_NO_START=1), when they are named after the install instead.
sandbox_missing=""
if [ "$os" = "Linux" ]; then
  for tool in bwrap:bubblewrap socat:socat rg:ripgrep bash:bash which:which; do
    command -v "${tool%%:*}" >/dev/null 2>&1 || sandbox_missing="$sandbox_missing ${tool#*:}"
  done
fi
if [ -n "$sandbox_missing" ] && [ "${SO_NO_START:-}" != "1" ]; then
  need "the sandbox tools agents run in:$sandbox_missing"
  pkgs="$pkgs$sandbox_missing"
fi

if [ "$count" -gt 0 ]; then
  # One word per package.
  if [ -n "$pkgs" ]; then install_lines how $pkgs; fi
  if [ "$count" -eq 1 ]; then first="this"; them="it"; else first="these"; them="them"; fi
  printf '\nToolroll needs %s first:%s\n\nInstall %s:%s\n\nThen run this again.\n' "$first" "$needs" "$them" "$hows" >&2
  exit 1
fi

agents=""
for one in claude codex; do
  if command -v "$one" >/dev/null 2>&1; then agents="$agents $one"; fi
done

package="${SO_PACKAGE:-toolroll@${SO_VERSION:-latest}}"
# The older package (standing-orders, before the rename) owns the `standing-orders` command, which the toolroll
# package also provides: npm refuses to install over it (EEXIST). So it is removed first, by name, and nothing else is;
# the toolroll package brings the `standing-orders` command back, and your data stays where it is.
if npm ls -g standing-orders --depth=0 >/dev/null 2>&1; then
  # A service set up from the old package (`standing-orders daemon install`) runs that package's files: said first, by
  # its file, with the command that sets it up again. Nothing here changes or removes the service itself.
  for unit in "$HOME"/Library/LaunchAgents/*.plist "${XDG_CONFIG_HOME:-$HOME/.config}"/systemd/user/*.service; do
    [ -f "$unit" ] || continue
    if grep -q "node_modules/standing-orders/" "$unit" 2>/dev/null; then
      say "Your Toolroll service ran from the old package ($unit). Set it up again with toolroll daemon install (or toolroll background on to keep the whole app running) once this finishes."
    fi
  done
  say "Removing the older standing-orders package first (npm uninstall -g standing-orders) …"
  if ! npm uninstall -g standing-orders --no-fund --no-audit --loglevel=error; then
    stop "npm couldn't remove the older standing-orders package. Run npm uninstall -g standing-orders yourself, then run this again."
  fi
fi
say "Installing $package …"
# Toolroll refuses to run programs others can change, so its files are made writable by you alone, whatever this
# shell's umask (Ubuntu's and Fedora's 0002 would make them group-writable).
umask 022
if ! npm install -g "$package" --no-fund --no-audit --loglevel=error; then
  stop "npm couldn't install it. If it said permission denied, give npm a folder you own: https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally"
fi
# Releases before the rename only have the older `standing-orders` name.
cli="toolroll"
command -v toolroll >/dev/null 2>&1 || cli="standing-orders"
say "Installed $("$cli" --version 2>/dev/null || echo "$cli")."

if [ -n "$sqlite_warn" ]; then
  current_node=$(command -v node 2>/dev/null) || current_node=""
  candidates=""
  candidate_count=0
  # List other installed Node paths without executing any of them (src/engine-sqlite-floor.ts).
  add_candidate() {
    p="$1"
    [ "$candidate_count" -lt 6 ] || return 0
    [ -n "$p" ] && [ "$p" != "$current_node" ] || return 0
    if [ -f "$p" ] || [ -L "$p" ]; then
      case ", $candidates," in *", $p,"*) return 0 ;; esac
      if [ -n "$candidates" ]; then candidates="$candidates, $p"; else candidates="$p"; fi
      candidate_count=$((candidate_count + 1))
    fi
  }
  for p in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    /opt/homebrew/opt/node/bin/node \
    /opt/homebrew/opt/node@*/bin/node \
    /usr/local/opt/node/bin/node \
    /usr/local/opt/node@*/bin/node \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node; do
    add_candidate "$p"
  done
  candidate_tail=""
  if [ -n "$candidates" ]; then
    candidate_tail=" Node executables on this computer (not checked; \`<path> --version\` says which): $candidates."
  fi
  say ""
  printf 'Warning: Your Node'\''s SQLite %s has a known bug that can rarely corrupt the database when several Toolroll processes share it. Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.%s\n' "$sqlite_warn" "$candidate_tail" >&2
fi

if [ -z "$agents" ]; then
  say ""
  say "No coding agent was found (Claude Code or Codex). Toolroll needs one to build your tasks:"
  say "npm install -g @anthropic-ai/claude-code (or npm install -g @openai/codex),"
  say "then sign in with claude auth login (or codex login)."
fi
# Installed only (SO_NO_START=1) with sandbox tools missing: they are needed before it starts.
if [ -n "$sandbox_missing" ]; then
  say ""
  say "Before you start it, install the sandbox tools agents run in:"
  install_lines say $sandbox_missing
fi

projects="${SO_PROJECTS:-}"
# The start command, with the folder single-quoted for a shell (a ' inside it becomes '\'').
q() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }

# Run inside a git repository (and no SO_PROJECTS chosen): Toolroll starts on that repository, here. Nothing in the
# environment or the repository's config may point it somewhere else: every git override is cleared (for git and for
# the Toolroll started below), no system or global config is read, and git's answer is kept only when it is a real
# folder holding a .git folder that contains the folder this was run in. Anything else is no repository: it says how to
# start in one instead of starting on an empty folder (a linked `git worktree` checkout, whose .git is a file, too).
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
  GIT_CEILING_DIRECTORIES GIT_DISCOVERY_ACROSS_FILESYSTEM GIT_NAMESPACE GIT_PREFIX GIT_CONFIG GIT_CONFIG_PARAMETERS \
  GIT_CONFIG_COUNT GIT_CONFIG_SYSTEM GIT_CONFIG_GLOBAL GIT_EXEC_PATH GIT_TEMPLATE_DIR 2>/dev/null || true
# The repository is identified apart from core.worktree too: its git folder must be exactly <top>/.git, and no
# core.worktree may be set (a nested repository pointing its worktree at an enclosing one is refused).
g() { GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.fsmonitor=false "$@"; }
repo_here() {
  cwd=$(pwd -P 2>/dev/null) || return 0
  top=$(g rev-parse --show-toplevel 2>/dev/null) || return 0
  [ -n "$top" ] || return 0
  top=$(cd "$top" 2>/dev/null && pwd -P) || return 0
  [ -d "$top/.git" ] || return 0
  gitdir=$(g rev-parse --absolute-git-dir 2>/dev/null) || return 0
  gitdir=$(cd "$gitdir" 2>/dev/null && pwd -P) || return 0
  [ "$gitdir" = "$top/.git" ] || return 0
  [ -z "$(g config --get core.worktree 2>/dev/null)" ] || return 0
  case "$cwd/" in
    "$top"/*) printf '%s' "$top" ;;
  esac
}
# Explanation only: never use a linked worktree to authorize autostart.
start_hint() {
  hinted_top=$(g rev-parse --show-toplevel 2>/dev/null) || hinted_top=""
  if [ -n "$hinted_top" ] && [ -f "$hinted_top/.git" ]; then
    say "Linked git worktree detected; autostart is disabled here. Run $cli from the main checkout."
  else
    say "Start it in a project: cd into a git repository and run $cli"
  fi
}
here=""
if [ -z "${SO_PROJECTS:-}" ]; then here=$(repo_here); fi

if [ "${SO_NO_START:-}" = "1" ]; then
  say ""
  if [ -n "$here" ]; then say "Start it in $here with: $cli"
  elif [ -n "$projects" ]; then say "Start it with: $cli --project-root $(q "$projects")"
  else start_hint; fi
  exit 0
fi

if [ -n "$here" ]; then
  if ( : </dev/tty >/dev/tty ) 2>/dev/null; then
    say ""
    say "Starting Toolroll in $here …"
    cd "$here"
    exec "$cli" </dev/tty >/dev/tty 2>&1
  fi
  say ""
  say "Start it in $here with: $cli"
  exit 0
fi

# Outside a repository with no SO_PROJECTS: nothing to start on yet (an empty ~/Projects isn't your project).
if [ -z "$projects" ]; then
  say ""
  start_hint
  exit 0
fi
mkdir -p "$projects"
# Piped into sh, this script's input is the download, not you: Toolroll opens on the terminal itself. With no terminal
# (a script, CI), it says how to start instead.
if ( : </dev/tty >/dev/tty ) 2>/dev/null; then
  say ""
  say "Starting Toolroll with your projects in $projects …"
  exec "$cli" --project-root "$projects" </dev/tty >/dev/tty 2>&1
fi
say ""
say "Start it with: $cli --project-root $(q "$projects")"
