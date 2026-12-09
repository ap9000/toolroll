# Linux

## Install

The installer works the same as on macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/ap9000/toolroll/main/install.sh | sh
```

It checks everything it needs first and, if anything is missing, lists all of
it with the commands that install it. It needs Node.js 22.20 or newer (22.23+, 24.21+ or 26 recommended — a distro Node linked to an older system SQLite starts with a warning), git 2.41
or newer (`sudo apt update && sudo apt install git`; Ubuntu 22.04's and Debian
12's are older, so get one from https://git-scm.com/downloads/linux there), and
the sandbox tools below. Your distribution's own `nodejs`
package is usually too old (Ubuntu 24.04's is 18): install Node from
https://nodejs.org/en/download (choose nvm, then `nvm install 22`) or from
[NodeSource](https://github.com/nodesource/distributions). If npm says permission denied, give it a folder
you own: https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally

## Install the sandbox tools

```sh
sudo apt update && sudo apt install bubblewrap socat ripgrep bash debianutils   # Debian, Ubuntu
sudo dnf install bubblewrap socat ripgrep bash which                            # Fedora
sudo zypper install bubblewrap socat ripgrep bash which                         # openSUSE
sudo pacman -S --needed bubblewrap socat ripgrep bash which                     # Arch
sudo apk add bubblewrap socat ripgrep bash which                                # Alpine
```

Leave out `sudo` when you are already root (a container). Toolroll runs
Claude and Gemini agents in a sandbox where its own secrets don't exist, and
the sandbox needs all of these (`which` is in `debianutils` on Debian and
Ubuntu). It runs on 64-bit Linux only (x86_64, aarch64): a 32-bit system
such as 32-bit Raspberry Pi OS has no sandbox for it. Until they're installed,
`toolroll` says which are missing and doesn't start. See
[Security](security.md).

## When the sandbox can't start

The sandbox needs unprivileged user namespaces. When the system denies one,
`toolroll` and `toolroll doctor` say so and show what bubblewrap said. They
don't guess the cause: settings that can deny it and that this machine shows
(Ubuntu's `kernel.apparmor_restrict_unprivileged_userns`, Debian's
`kernel.unprivileged_userns_clone`, `user.max_user_namespaces`) are listed as
what may be denying it, since a container can show its host's setting while
its own profile is what denies. The fix belongs to whoever runs the
computer: an AppArmor profile for `/usr/bin/bwrap` that allows `userns`, or
turning the setting on. In a container (Docker, devcontainers, Codespaces),
its seccomp or AppArmor profile usually denies it: allow user namespaces in
a profile for that container. `--security-opt seccomp=unconfined
--security-opt apparmor=unconfined` also works, but weakens the container's
own protection. Without a sandbox, an instance operator can still let agents
run without OS confinement with `toolroll config unconfined-agents allow`
(their password; logged; not while Toolroll runs without a password).

## When Toolroll says a program "can't be trusted"

Toolroll only runs its sandbox helper and your agents' sign-in checks from
files nobody else can change. On Ubuntu and Fedora the default `umask` is
0002, so `npm install -g` into a folder you own (nvm, `~/.npm-global`) makes
those files writable by your group. `toolroll doctor` names each path that
fails and why (owned by someone else, writable by the group or by everyone,
an extended ACL) and prints the exact `chmod` commands for those paths only:
one recursive command for Toolroll's own package, one per folder above it,
never a recursive one on a shared folder or another program's install. Run
them, then `toolroll doctor` again. If anyone else uses this computer,
reinstall too, after `umask 022`. The installer (`install.sh`) and
`toolroll update` already make Toolroll's files writable by you alone.

## Start over without a password

If Toolroll was started before the sandbox tools were installed, it may
have set itself up with a password. When it says "This Toolroll was set up
with a password", you can start over without one:

1. Stop Toolroll everywhere: run `toolroll stop`, run
   `toolroll background off` if you turned that on, and quit every terminal
   window running `toolroll`. Check that nothing still listens:
   `ss -ltnp | grep node` (on a Mac, `lsof -nP -iTCP -sTCP:LISTEN | grep node`)
   shows no Toolroll.
2. Know what you discard: moving the folder aside leaves behind everything
   that installation holds: its tasks, results, settings and saved
   password. Your projects' own folders aren't touched. Nothing is deleted:
   move the folder back to undo.
3. Move Toolroll's folder aside, then start again:

   ```sh
   mv ~/.config/toolroll ~/.config/toolroll.old
   toolroll
   ```

   The folder is `~/.config/toolroll` on Linux and macOS
   (`$XDG_CONFIG_HOME/toolroll` when `XDG_CONFIG_HOME` is set). Older
   installs may use `standing-orders` or `nightorders` instead of
   `toolroll`; if you set `TOOLROLL_DB`, it's the folder holding that file.

## Uninstall

Removing Toolroll and removing its data are two separate steps.

1. Stop it and remove its services: `toolroll stop`, then
   `toolroll background off` if you turned that on (it removes the login
   service) and `toolroll daemon uninstall` if you set up a watch service,
   and quit every terminal running `toolroll`.
2. Remove the command: `npm uninstall -g toolroll` (and
   `npm uninstall -g standing-orders` if an older install left it).
3. Only if you also want its data gone: tasks, results, settings, saved
   password, keys you gave it and the runtimes `toolroll update` staged all
   live in `~/.config/toolroll` (`$XDG_CONFIG_HOME/toolroll` when that is
   set). Moving it aside (`mv ~/.config/toolroll ~/.config/toolroll.old`)
   keeps a way back; deleting it can't be undone. Your projects' own
   folders aren't touched either way.

## Process containment

On a first start you may see:

> Agents run without Linux process containment on this machine (it needs a
> delegated cgroup). That's fine for trying Toolroll; see docs/guide/linux.md
> to turn it on.

Without containment, Toolroll still tracks and stops every agent, setup
and check process it starts. With it, each one runs in its own cgroup, so
nothing it leaves behind outlives a stop.

To turn it on, you need cgroup v2, Linux 5.14 or newer, and a cgroup this
user may manage. The simplest way is the user service below with
`Delegate=yes` under `[Service]`, and `--containment preferred` added to
`ExecStart` (or `TOOLROLL_CONTAINMENT=preferred`). Inside Docker, the
container's cgroup is usually read-only, so containment stays off there.

`toolroll up --verbose` prints the exact reason; a service log always
has it. [Process containment](../PROCESS_CONTAINMENT.md) has the details.

## Keep it running

`toolroll up` runs until you stop it. To keep it running after you log
out, run it as a user service. Save this as
`~/.config/systemd/user/toolroll.service`:

```ini
[Unit]
Description=Toolroll

[Service]
ExecStart=/usr/bin/env toolroll up --project-root %h/Projects --no-open
Restart=on-failure

[Install]
WantedBy=default.target
```

Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now toolroll
loginctl enable-linger "$USER"     # keep it running when you're logged out
journalctl --user -u toolroll -f   # what it's doing
```

If `toolroll` isn't on the service's PATH, use the full path from
`command -v toolroll` in `ExecStart`.

## Reaching it from elsewhere

On a server, put it on your tailnet: `toolroll up --host 0.0.0.0
--allow-host <machine>.ts.net:4180`, and open `http://<machine>.ts.net:4180`
from your laptop or phone.
