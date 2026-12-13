// Which refusals mean "not allowed" and which mean "someone else has it".
//
//   node web/test/porterror.test.js
//   deno run web/test/porterror.test.js

import { test, eq, ok, run } from "./harness.js";
import { PERMISSION, FIX_ACCESS, openFailureName, openFailureText } from "../js/porterror.js";

test("the system's own wording for a permission refusal is told apart", () => {
  // serialport on Linux: the strerror text of EACCES.
  eq(openFailureName("permission denied: Permission denied"), PERMISSION, "the app's wording");
  eq(openFailureName("Permission denied"), PERMISSION, "strerror alone");
  eq(openFailureName("open /dev/ttyACM0: EACCES"), PERMISSION, "the errno name");
  eq(openFailureName("Permission denied (os error 13)"), PERMISSION, "a Rust io error");
});

test("a port another program holds keeps its own answer", () => {
  eq(openFailureName("Device or resource busy"), "NetworkError", "EBUSY");
  eq(openFailureName("Resource busy"), "NetworkError", "macOS");
  eq(openFailureName("The port is in use"), "NetworkError", "in use");
  // Windows reports a COM port held by another program as access denied: busy.
  eq(openFailureName("Access is denied."), "NetworkError", "Windows, held by another program");
});

test("anything else is an invalid state, as before", () => {
  eq(openFailureName("/dev/ttyACM0 is not a serial port"), "InvalidStateError", "not listed");
  eq(openFailureName("too many ports open"), "InvalidStateError", "too many");
  eq(openFailureName("unsupported baud rate"), "InvalidStateError", "baud");
});

test("the permission message names the fix, the busy one does not", () => {
  const linux = openFailureText(PERMISSION, { linux: true });
  ok(/dialout/.test(linux) && /log in again/.test(linux), "names the group and the log in");
  ok(!/another program/i.test(linux), "does not blame another program");
  ok(!/Fix access/.test(linux), "no button promised when there is none");
  ok(/Fix access/.test(openFailureText(PERMISSION, { linux: true, canFix: true })), "the button, when it is there");
  ok(!/dialout/.test(openFailureText(PERMISSION, { linux: false })), "no group on other systems");
  const busy = openFailureText("NetworkError");
  ok(/Another program has this port open/.test(busy), "the old message is kept");
  ok(!/dialout/.test(busy), "and says nothing about groups");
  eq(openFailureText("SecurityError"), null, "other names are left to the caller");
  eq(FIX_ACCESS, "serial-access", "the action's name");
});

run();
