# subagent-panes

[![Release](https://img.shields.io/github/v/release/neelrocketbots/claude-subagent-panes)](https://github.com/neelrocketbots/claude-subagent-panes/releases/latest)
[![License](https://img.shields.io/github/license/neelrocketbots/claude-subagent-panes)](LICENSE)

A Claude Code mod that opens a terminal pane for each subagent, laid out like Claude Code's own view of one.

![A terminal pane following a subagent](docs/images/panes.png)

## Install

```
claude plugin marketplace add neelrocketbots/claude-subagent-panes
claude plugin install subagent-panes@claude-subagent-panes
```

## Terminals

Works in tmux, iTerm2 and Rex; nested, the innermost wins. Anywhere else Claude Code draws each pane itself:

- It shows the same log in simpler colours, with the tokens and the directory under it. It has no run time and no input line: typing to a subagent needs a terminal pane.
- Claude Code places a pane nobody asked for only from 144 columns (110 once you have asked for that subagent's pane). On a narrower terminal it waits, undrawn, until the terminal widens or `/panes open` names it, which draws it at any width.
- Closing one with its close mark or key works as closing a terminal pane does.
- [Layout](#layout) does not apply, and no pane waits for room.
- A session with nothing on screen, such as `claude -p`, gets no panes.

Among the terminals, only Rex has been run by hand. tmux is tested in CI against a real server; iTerm2 still only against fakes, and tmux below 3.0 has not been tried.

In Rex the pane's viewer is started without a shell, so your shell's startup files do not run for it. It is given Claude Code's `PATH`, so it finds `perl`, `git` and the clipboard tools where the session does, and `SUBAGENT_PANES_IMAGES` and `SUBAGENT_PANES_PASTE` when they are set there.

## Layout

The `layout` option says where panes go in Rex. tmux and iTerm2 always split, whatever it says.

- `split` (default): the session's pane is split, as below.
- `float`: the first pane is a floating layer over the right of the window, 40% of its width (more where 45 columns need it) and 90% of its height; later panes split inside the layer. The session's pane is never split. A window too small for the layer counts as full.
- `tab`: each subagent gets a tab of its own, and Rex shows its status there. There is always room for one.

With `split`:

- The first pane takes 40% of the session's pane: to the right if that pane is wide, else below. iTerm2 cannot size panes.
- Later panes split the largest agent pane in half, along its longer side.

In every layout:

- A new pane takes the place of a finished one when there is one. A failed pane is never reused.
- No pane is smaller than 45 columns by 10 rows (a tab has the whole window). When the window is full, a new pane waits for one to finish.
- Focus never moves, and a subagent never waits for its pane.

## What a pane shows

The same view Claude Code gives of a subagent: the task, its replies, and between them one dim line summing up its tool calls. A row above the input line shows run time and tokens, and turns into `Done in ...` at the end. A row under it shows where the subagent works, as a statusline would: the directory (a worktree's is written from the session's), the git branch, how many files changed and the commits ahead of and behind its upstream, in colour. It is checked every 5 seconds.

The pane also tells the terminal what its subagent is doing (working, done, failed or idle), with the task and the subagent's name, through the program status protocol (OSC 7501). Rex shows it in its tab headers and session picker for as long as the pane is there; other terminals ignore it.

```
Inspect coupon.js
haiku-5-5

┃ Count the lines in coupon.js and tell me.

⏺ I'm counting the lines in coupon.js first.

  Ran 1 shell command

> stop after this file

✓ completed

coupon.js has 16 lines.
```

Set `detail` to `full` to list each tool call with the start of its result.

## Typing into a pane

The input line at the bottom sends what you type to the subagent as a message, as soon as you press Enter. It shows as `> ...` with `(queued)` under it, which turns into `(read)` when the subagent takes the message in, between two of its steps. `(not delivered)` means it did not arrive, and `(not read: the subagent finished first)` that it arrived too late. The input locks once the subagent reports.

Ctrl+V pastes the image on the clipboard: it shows as `[Image #1]` in the line and is sent with it. So does an image file's path, which is what some terminals paste for a copied image and what dropping a file types. In Rex, kitty and Ghostty (not under tmux) a thumbnail of each image is drawn under the sent line. A message is plain text, so the image goes as a file in the session's cache folder, which the subagent opens with its Read tool (it may ask for permission to read it). It needs macOS, or `wl-paste` or `xclip` elsewhere.

Typing needs a terminal pane and `perl`; without `perl` the pane only follows the log.

## When panes close

| Subagent | Pane |
| --- | --- |
| `completed` or `stopped` | Closes 20 seconds later |
| `failed` | Stays until you close it |
| You close it | In Rex its room is used again at once; a subagent still running works on without a pane. `/panes open` brings it back |
| Teammate ends a turn | Shows `✓ idle`, closes 20 seconds later; a message that wakes it opens a fresh pane |
| Session ends | The remaining panes close; a failed one stays in a terminal |

A forked skill's subagent (such as the reviewer `/code-review` starts) gets its pane at its first tool call, headed by the skill's name and prompt.

A teammate that already has a terminal pane of its own gets no second one.

## Options

| Option | Values |
| --- | --- |
| `panes` | `on` (default), `off` |
| `detail` | `summary` (default), `full` |
| `layout` | `split` (default), `float`, `tab`: see [Layout](#layout) |

`SUBAGENT_PANES=off` in the environment also turns the mod off. Changing an option reloads the mod. Panes already open stay with it over a reload: the subagent goes on being logged there, what you type still reaches it, and the pane closes as it would have. They close at once when the change turned the mod off, unless `/panes` has said otherwise in this session.

## The /panes command

`/panes` runs at once, mid-turn too.

| Command | What it does |
| --- | --- |
| `/panes` | Lists the session's subagents (the last 100) in start order, numbered, each with its status and whether it has a pane |
| `/panes open <number or name>` | Opens a pane for one that has none, by its number in the list, else its name or title, else the start of either |
| `/panes on`, `/panes off` | Overrides the `panes` option for the rest of the session, over reloads too |

A finished subagent stays in the list until the session ends. One shown as `ended` is gone, but how it ended is not known.

With panes off no new pane opens, and the open ones stay and close as they would. `/panes open` still opens the one it names. It also draws a pane of Claude Code's that is waiting for a wider terminal. `SUBAGENT_PANES=off` wins over all of it.

The time in a reopened pane, or in one that opens late, is counted from when the subagent started. Where that is not known (a finished subagent, or a teammate) no time is shown.

A reopened pane of a finished subagent shows its replies from its transcript and how it ended. It does not close by itself, and no new pane takes its place: close it yourself, or it closes with the session. `/panes open` on a finished subagent whose pane is still open keeps that pane in the same way.

## Troubleshooting

When a pane does not open, the reason is in `~/.cache/claude-subagent-panes/<session id>/why.txt`: one line per opening, with the terminal calls that failed. Logs live in the same folder and are removed when the session ends; `why.txt` stays. Files older than 14 days, `why.txt` among them, are removed when a session next starts its first subagent, and so are folders left empty for an hour.

## Development

`bash scripts/check.sh` validates and tests the mod and its viewer. CI runs it on macOS for pull requests and pushes to `main`, and once a week. The tmux test needs tmux and Node 22.18 or later; without them it says it was skipped, and CI fails instead.

## Licence

Apache-2.0, see `LICENSE`.
