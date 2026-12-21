# Security

## Reporting a problem

Report it privately on GitHub with **Report a vulnerability** under this repository's Security tab (https://github.com/dash1101/rpcortex-studio/security/advisories/new), or email **support@phylaxlabs.app** with "security" in the subject. Please don't open
a public issue for it. A useful report names the Studio version
(`rpcortex-studio --version`), the computer's system, which part is affected,
what an attacker needs and what they get, and the steps.

Reports are read by the maintainer, who replies to confirm and keeps the
reporter told how the fix is going. A fix ships in a release like any other,
with a line in its notes; the reporter is credited there unless they would
rather not be.

## Supported versions

Only the latest release gets fixes. The single programs, the desktop app and the
Android app are all rebuilt at every release, and Orbit updates to it.

## What counts

Studio sits between a computer and a board, and should not let either one reach
further into the other than the person using it asked for. A way around any of
these is a security problem:

- **The network bridge** fetches only `http` and `https`, never a file on the
  computer, never the computer itself or a link-local address unless named with
  `--bridge-allow`, only the hosts on `--bridge-allow` when it is given, and no
  more than `--bridge-max` (README, "The network bridge").
- **A board cannot make the computer do more than the command asked for.** A
  board, or something pretending to be one, that makes `rpc get`, `backup` or a
  transfer write outside the place it was told to, or makes the computer run
  anything, is a security problem.
- **Wi-Fi** connects only to a board showing the host key pinned for it at
  pairing. The desktop app's SSH key is readable by the computer's account only.
- **Bluetooth** never sends the pairing secret over the air, and the browser
  keeps it as a non-extractable key.
- **Passwords** typed for a board or for sudo go only to that board. They are
  never saved; a sudo password is held in memory for the rest of the connection
  so a later request does not ask again.
- **`rpc gateway`** gives an SSH key a terminal on one board, which still asks
  for its own login, and nothing else on the computer.
- **The desktop app's page** loads only its own files and reaches only the
  RPCortex release files, and can open a serial port only by a path the system
  lists as one (README, "The desktop app").
- **Releases.** Each program matches the `SHA256SUMS` published beside it, and
  the Android app is signed.

These are known and by design:

- Anyone who can use the computer's account can use what Studio keeps there: the
  paired boards and the desktop app's SSH key.
- The bridge reaches other machines on the local network unless `--bridge-allow`
  narrows it, as any program on the board's behalf would.
- `RPC_PASSWORD`, when it is set, is visible to other programs of the same
  account, as any environment variable is.

Problems in the OS on the board go to the same address; [RPCortex's
SECURITY.md](https://github.com/dash1101/RPCortex/blob/main/SECURITY.md) says what
it covers.
