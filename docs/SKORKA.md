# SKORKA

SKORKA is a fork of [Orca](https://github.com/stablyai/orca). It keeps Orca's app and adds the changes below. Inside, the app still uses Orca's names ([why](#names-and-why-there-is-no-installer)).

## What is different from Orca

- **Messages never cancel an agent's turn.** A message sent while an agent is working is steered into the turn when the agent supports that, and otherwise waits for the turn to end. The "send now" button on a waiting message reads "Steer" and is hidden for agents that can only queue.
- **Agent-to-agent mail steers by default and can carry files.**
- **Tailscale replaces the Orca Cloud Relay.** Phones and other computers reach this app over your own tailnet. The app never connects to the Orca Cloud Relay.
- **Skynet plugin, built in.** It gives an inbox for messages from other people's SKORKA over Tailscale, with screenshots, clips and files.
- **You approve outside messages.** A message from someone else reaches one of your agents only after you say yes, unless you chose "always allow" for that person. While their message drives an agent, the agent's permission requests come to you.
- **Chat performance harness** for measuring long chats (`config/scripts/performance/native-chat`).

## Running SKORKA

SKORKA runs from this folder's source, beside an installed Orca. You need Git, Node.js 24 and pnpm (`npm install -g pnpm`).

```sh
node config/scripts/development/launch/launch-skorka.mjs
```

The launcher updates the checkout when it is on a clean `main`, installs dependencies when they changed, then starts the app with its window titled SKORKA. The first start, and the first start after an update, takes several minutes. Keep the terminal open: closing it closes SKORKA. `--no-update` skips the update and `--dry-run` only prints what would happen.

On Windows, a desktop shortcut can run it: target `cmd.exe`, arguments `/c "node config\scripts\development\launch\launch-skorka.mjs || pause"`, and "Start in" set to this folder.

Started this way, SKORKA keeps its settings and sessions in its own folder (`orca-dev` in your app-data folder, `%APPDATA%\orca-dev` on Windows), so it does not touch an installed Orca's data. Its command-line tool is `orca-dev`. It runs in Orca's developer mode, which opens a debugging port that only programs on the same computer can reach.

One folder is shared with an installed Orca: `.orca` in your home folder. It holds your keyboard shortcuts, your sign-ins to integrations such as Linear and Jira, and the small scripts that report agent status. A change to a shortcut or a sign-in in one app shows up in the other. Each app rewrites the status scripts when it starts, so if status badges in one app act oddly after the other was updated, restart it.

## Names, and why there is no installer

Inside, SKORKA still uses Orca's names: the app id `com.stablyai.orca`, the `orca` and `orca-dev` commands, the `orca://` link scheme, the data folders and the update feed. Dozens of files read those names, so renaming them is a large change that would conflict with every Orca update.

**Do not build, run or install a packaged SKORKA** (`pnpm build:win`, `build:mac`, `build:linux`, `build:unpack`) on a computer that has Orca. A packaged build carries Orca's identity: its installer installs over Orca, it opens Orca's data folder, and its updater looks for Orca's releases. Run SKORKA from source instead. A SKORKA installer needs the full rename first.

## Sending a message between two computers

Both people need Tailscale installed and signed in, and each computer must be able to reach the other on the tailnet (same tailnet, or the machine shared from the Tailscale admin page).

1. On both computers, open SKORKA, turn on the **Skorka Skynet** plugin and approve its permissions.
2. While the plugin is on and Tailscale is connected, SKORKA listens for peers on port **41731** of that computer's Tailscale address (the `100.x.x.x` one) and on no other address. Windows may ask to allow network access the first time. Allow it.
3. In the **Skynet Inbox** panel, open **Peers** and press **Message** next to the other person's computer, or type their Tailscale login in the **Inbox** tab. Write a message and send. A login with no computer named goes to the one of their computers that has SKORKA open. An address such as `http://100.x.x.x:41731` also works.
4. The receiver sees a prompt naming the sender, once per message even when it carries files. After they approve, the message lands in their inbox, or in the agent session it was sent to. The sender's panel shows "Sending" until then, and the reason if it fails.

To stop being asked about someone you trust, tick **Always allow** on their prompt. To hear from certain people only, list their Tailscale logins in the plugin's **Allowed peer logins** setting.

If a send fails with "Could not reach", check on the receiving computer that SKORKA is open with the Skorka Skynet plugin on, that Tailscale is connected, and that the firewall allowed SKORKA. If the receiver leaves the prompt unanswered for about five minutes, the sender is told there is no answer yet. A late yes still delivers that message, so ask before sending it again.

## Taking in new Orca changes

```sh
git fetch upstream
git switch -c sync/<date> main
git merge upstream/main
```

Fix conflicts by keeping Orca's code and re-applying the SKORKA behaviour on top. Open the pull request against `KingMoonk/SKORKA`, never against `stablyai/orca`:

```sh
gh pr create --repo KingMoonk/SKORKA --base main
```

Orca's scheduled jobs that only make sense for Orca itself (hourly mac build, download badge, runner demand, cache sweeps, typecheck cache warm-up, Android dependency submission) are turned off on this fork. They have come back on after a merge before, so check after each sync with `gh workflow list --all --repo KingMoonk/SKORKA`. Turn one off or on with `gh workflow disable|enable <file> --repo KingMoonk/SKORKA`.

## Checks

GitHub runs the full checks on every pull request. Locally, run only the tests for files you changed (see [AGENTS.md](../AGENTS.md)).
