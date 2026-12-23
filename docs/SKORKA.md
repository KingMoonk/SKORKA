# SKORKA

SKORKA is a fork of [Orca](https://github.com/stablyai/orca). It keeps Orca's app and adds the changes below. The app, its folders and its commands are still named Orca.

## What is different from Orca

- **Messages never cancel an agent's turn.** A message sent while an agent is working is steered into the turn when the agent supports that, and otherwise waits for the turn to end. The "send now" button on a waiting message reads "Steer" and is hidden for agents that can only queue.
- **Agent-to-agent mail steers by default and can carry files.**
- **Tailscale replaces the Orca Cloud Relay.** Phones and other computers reach this app over your own tailnet. The app never connects to the Orca Cloud Relay.
- **Skynet plugin, built in.** It gives an inbox for messages from other people's SKORKA over Tailscale, with screenshots, clips and files.
- **You approve outside messages.** A message from someone else reaches one of your agents only after you say yes, unless you chose "always allow" for that person. While their message drives an agent, the agent's permission requests come to you.
- **Chat performance harness** for measuring long chats (`config/scripts/performance/native-chat`).

## Sending a message between two computers

Both people need Tailscale installed and signed in, and each computer must be able to reach the other on the tailnet (same tailnet, or the machine shared from the Tailscale admin page).

1. On both computers, open SKORKA, turn on the **Skorka Skynet** plugin and approve its permissions.
2. While the plugin is on and Tailscale is connected, SKORKA listens for peers on port **41731** of that computer's Tailscale address (the `100.x.x.x` one) and on no other address. Windows may ask to allow network access the first time. Allow it.
3. In the **Skynet Inbox** panel, fill in the other person's Tailscale login or MagicDNS name, write a message, and send. An endpoint such as `http://100.x.x.x:41731` also works.
4. The receiver sees a prompt naming the sender. After they approve, the message lands in their inbox, or in the agent session it was sent to.

To stop being asked about someone you trust, tick **Always allow** on their prompt. To hear from certain people only, list their Tailscale logins in the plugin's **Allowed peer logins** setting.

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

Orca's scheduled jobs that only make sense for Orca itself (hourly mac build, download badge, runner demand, cache sweeps, Android dependency submission) are turned off on this fork. Turn one back on with `gh workflow enable <file> --repo KingMoonk/SKORKA`.

## Checks

GitHub runs the full checks on every pull request. Locally, run only the tests for files you changed (see [AGENTS.md](../AGENTS.md)).
