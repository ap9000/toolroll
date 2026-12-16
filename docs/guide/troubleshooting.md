# Troubleshooting

**`npm error EEXIST: file already exists … bin/standing-orders` while
installing.** The older `standing-orders` package is still installed, and npm
won't replace its command. Remove it, then install again:
`npm uninstall -g standing-orders && npm i -g toolroll`. Your data
stays where it is, and the `standing-orders` command comes back with Toolroll.

**The agent stopped with an error.** It stops after one failure. Open
**What the agent said** in Live or Steps, fix the cause, then press `r` to
review and retry. Those cleaned last lines stay inside Toolroll; they never
go to chat, push, email or webhooks. Machine glitches retry automatically,
up to three consecutive failures. `x` stops retries on a waiting task; `x`
again resumes them. `X` cancels. Each action asks first. See
[When a build fails](getting-started.md#when-a-build-fails).

**A task plans first when it looks small.** Task sizing is off by default.
Only clearly tiny changes skip planning on the automatic route. See
[Task sizing](routing.md#task-sizing) for the setting and its model call.

**"Sorting needs an OpenRouter key."** Add one in Settings → AI providers →
OpenRouter. **Check again** there tests it.

**Codex works in my terminal, but Agents says its sign-in could not be checked.**
Run `codex login status` in your terminal. If it reports a ChatGPT login and
Toolroll reports exit 127, check which executable the Toolroll service sees.
A terminal launcher can forward to another `codex` that lives outside
Toolroll's trusted PATH. Put the native Codex installation in a directory
owned by your user on the service's PATH, such as `~/.local/bin`. If you
change the service's PATH, restart the service when idle. In **Agents**,
choose **Check again** to verify the existing login.

**"Claude isn't signed in on this computer."** A Draft zone uses Claude
Code's own sign-in: run `claude` in a terminal and sign in.

**"Email isn't set up yet."** Settings → Email, then **Send a test email**.

**"There's no tool called … in this project."** Add it on Settings → Tools,
set its secrets, and **Test** it.

**"Set the secret … on the step first."** Open the Web request zone in
**Edit flow** → Secrets, and save it there.

**"There's no one to send it to: the card has no email address."** The card
doesn't mention an email address; ask for one in the form that makes it.

**A card waits with "Trying again in 5 minutes".** Something it calls
didn't answer. It tries twice more (5 and 15 minutes), then takes the
failure path. **Insights** has the run's log.

**The builder is disconnected.** Start `toolroll up` again on the
computer where your projects are; queued work resumes.

**"Too many wrong passwords. Try again in 15 minutes."** Five wrong
passwords in a row lock a name. Wait, or restart Toolroll to clear
it. **Audit log** (filter Sign-ins) shows the attempts.

**Forgot your password.** On the Mac running Toolroll, open the Mac app and
choose **Sign in with Touch ID** or **Sign in with your Mac password**.
The app uses the login saved by `toolroll up`. If Toolroll refuses that
login, enter your current Toolroll password.

On the computer running Toolroll, your first
password is saved in `~/.config/toolroll/.toolroll-secrets/up-login.txt`
until you change it (the sign-in page, opened on that computer, shows the
exact path). Changed it and forgot? Run `toolroll password reset` in a
terminal on that computer: type the new one twice. Its browser sessions,
remembered passwords, paired chats, phone notifications, lead sessions and
lead tokens end; API and MCP tokens and coordinator credentials stay (revoke
them in Settings → Sessions & tokens and with `toolroll coordinator revoke`).
The reset tells you when the saved file no longer works; delete it yourself. With more than one
person, add `--as <name>`.
Anyone who can run commands as you on that computer can do this, just as
they could read the saved file. Accounts that sign in with an identity
provider reset their password there instead.

**The sign-in page asks for a password on a password-free install.**
Signing in without a password works only on the computer running Toolroll:
there, run `toolroll open --web`. From a phone or another computer, set a
password first (`toolroll password set` on that computer).

**"database is locked" from the command line.** The app was writing at that
moment: run the command again.
