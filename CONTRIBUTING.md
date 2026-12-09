# Contributing to RPCortex Studio

RPCortex Studio is the computer's side of an RPCortex device, built by one
person, [dash1101](https://github.com/dash1101). Bug reports, ideas and fixes are
all welcome; this page says where each goes and what makes a change easy to take
in.

## The licence first

Studio is source-available, not open source ([LICENSE](LICENSE)). Contributions
are accepted under its section 5: whoever submits one gives the author a
permanent, royalty-free right to use, change and distribute it as part of
RPCortex, and confirms it is theirs to give. Code copied from elsewhere needs a
licence that allows that, and a note saying where it came from.

## Where things go

| What | Where |
|---|---|
| A bug in `rpc`, `rpc tui`, the desktop app, the browser tool or the Android app | [Issues](https://github.com/dash1101/rpcortex-studio/issues/new/choose), the bug form |
| An idea | Issues, the feature form |
| A question | [Discord](https://discord.gg/hcEWwSNDBa) |
| A security problem | Email, never an issue: [SECURITY.md](SECURITY.md) |
| The OS on the board, or the link protocol itself | [RPCortex](https://github.com/dash1101/RPCortex) |
| The package index | [RPCortex-repo](https://github.com/dash1101/RPCortex-repo) |

## How it fits together

Every part speaks the link protocol, which is defined in the RPCortex repository
([LINK.md](https://github.com/dash1101/RPCortex/blob/main/LINK.md)). A change to
the protocol starts there, as an issue, because the firmware and all of Studio
move together.

| Directory | What |
|---|---|
| `rpctool/` | `rpc`, `rpc tui`, the bridge and the gateway, in Python with pyserial as the one dependency |
| `web/` | The browser tool, which is also the desktop app's page |
| `desktop/` | The desktop app (Tauri), which gives `web/` the computer's serial ports and Wi-Fi |
| `android/` | The Android app |
| `tests/` | The tests, against a pretend device (`tests/mockdev.py`) written from the firmware's source |

## Proving a change

```
python3 -m unittest discover -s tests
```

No board is needed: the tests run every command against the pretend device, and
`tests/test_web_js.py` runs the browser tool's own tests under Deno or Node. CI
runs them on Linux, Windows and macOS, builds the desktop app on all three, and
builds the Android app. A change that only a real board can show is worth
trying on one, and saying which.

## Pull requests

- Against `main`, one change per pull request.
- A change people would notice adds a line to `CHANGELOG.md` under
  `## Unreleased`, in New, Improved, Fixed or Changed.
- Commit messages say what changed, in a sentence; the body says why and how it
  was proven.
- A release is a tag, `vX.Y.Z`, made by the maintainer; CI builds the programs
  from it and checks the version matches.

## Conduct

[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies in issues, pull requests and the
Discord.
