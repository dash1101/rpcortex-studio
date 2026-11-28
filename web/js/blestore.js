// The Bluetooth link's credentials in this browser (LINK.md "Over Bluetooth"): one
// per board, in IndexedDB. The secret is kept as the non-extractable key
// blechan.js's importSecret made, so nothing on this page, or any script that runs
// on its origin later, can read the bytes back: it can only use the key, here.

const DB = "rpc-studio", STORE = "ble-creds";

function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE, { keyPath: "id" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => { d.close(); resolve(out && "result" in out ? out.result : undefined); };
    t.onerror = () => { d.close(); reject(t.error); };
  });
}

/** { id (hex), key (CryptoKey), name (what the board advertises), user, board, at } */
export const saveCred = (c) => tx("readwrite", (s) => s.put(c));
export const listCreds = async () => {
  try { return (await tx("readonly", (s) => s.getAll())) || []; } catch (e) { return []; }
};
export const forgetCred = (id) => tx("readwrite", (s) => s.delete(id));
