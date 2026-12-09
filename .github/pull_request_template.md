## What this changes

<!-- What it does and why. Link the issue it fixes, if there is one. -->

## How it was checked

<!-- Which tests ran, and on which systems and boards. Anything that needed a real
     board and could not be tried on one is worth naming here. -->

- [ ] `python3 -m unittest discover -s tests` passes
- [ ] The browser tool's tests (`web/test/`, run by `tests/test_web_js.py` under Deno or Node), if `web/` changed
- [ ] `cargo test` in `desktop/src-tauri`, if the desktop app changed; `./gradlew :core:test` in `android/`, if the Android app changed
- [ ] Tried against a board: <!-- which one, over USB, Wi-Fi or Bluetooth, or none -->

## Notes for the changelog

<!-- A line for CHANGELOG.md's `## Unreleased`, under New, Improved, Fixed or
     Changed. Leave it out for a change nobody using Studio would notice. -->

## Before it can be merged

- [ ] This contribution is mine to give, and I agree to the terms in section 5 of the [LICENSE](https://github.com/dash1101/rpcortex-studio/blob/main/LICENSE): the author may use, change and distribute it as part of RPCortex.
- [ ] AI tools: <!-- "not used", or which parts they helped with. A person has read and tested all of it either way. -->
