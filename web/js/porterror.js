// What a serial port that would not open means, in words that say what to do.
// No DOM, so the tests run it in Node and Deno.
//
// Two different things used to arrive here as one: a port another program holds
// open, and a port this account is not allowed to open at all (on Linux, an
// account outside the dialout group). The first is fixed by closing the other
// program, the second by changing who may open the port, so they are told apart.
//
// The desktop app (serial.rs) starts the text of a refusal by the system with
// "permission denied" on Linux and macOS. On Windows a COM port that another
// program holds also fails with "Access is denied", which is the busy case, so
// that wording is never read as a permission problem.

// The DOMException name for "this account may not open the port". Web Serial has
// no name of its own for it (Chrome says NetworkError for both), and SecurityError
// already means the browser refused the page.
export const PERMISSION = "PermissionError";

const PERMISSION_TEXT = /permission denied|\bEACCES\b|os error 13/i;
const BUSY_TEXT = /busy|denied|in use|resource/i;

// The DOMException name for the text the desktop app sent back when it could not
// open a port.
export function openFailureName(text) {
  const s = String(text);
  if (PERMISSION_TEXT.test(s)) return PERMISSION;
  return BUSY_TEXT.test(s) ? "NetworkError" : "InvalidStateError";
}

export const FIX_ACCESS = "serial-access";

// The line shown for a port that could not be opened, or null for a name this does
// not explain. `linux` is true on Linux, where the cause is the dialout group and
// the fix is a group or a udev rule; `canFix` when the desktop app can write that
// rule itself (the Fix access button).
export function openFailureText(name, { linux = false, canFix = false } = {}) {
  if (name === PERMISSION) {
    if (!linux) return "This account is not allowed to open the serial port. Check the port's permissions, then choose the device again.";
    const why = "This account is not allowed to open the serial port, because it is not in the dialout group (uucp on some distributions).";
    return canFix
      ? why + " Fix access lets the logged in account use RPCortex boards at once, with no logging out. Or add the account to that group and log in again."
      : why + " Add it to that group and log in again.";
  }
  if (name === "NetworkError") return "Another program has this port open: a terminal, Thonny, rpc term, or this page in another tab. Close it there, then choose the device again.";
  return null;
}
