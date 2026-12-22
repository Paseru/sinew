// Encryption shared by the pages. The key only lives in the part of the link after `#`.

const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const toBase64Url = (bytes) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const importKey = (key) => crypto.subtle.importKey("raw", fromBase64Url(key), "AES-GCM", false, ["encrypt", "decrypt"]);
const algorithm = (iv, purpose) => ({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) });

/** The reverse of `seal` in crates/claakecode-taff/src/share.rs. Fails when the key is not the right one. */
export async function openSealed(bytes, key) {
  const plain = await crypto.subtle.decrypt(algorithm(bytes.slice(0, 12), "claake-page-v1"), await importKey(key), bytes.slice(12));
  const start = 4 + new DataView(plain).getUint32(0);
  return { name: new TextDecoder().decode(plain.slice(4, start)), content: plain.slice(start) };
}

/** Messages of a discussion: same format as crates/claakecode-taff/src/rooms.rs. */
export async function sealMessage(message, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(message));
  const sealed = await crypto.subtle.encrypt(algorithm(iv, "claake-room-v1"), await importKey(key), plain);
  return toBase64Url(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
}

export async function openMessage(body, key) {
  const bytes = fromBase64Url(body);
  const plain = await crypto.subtle.decrypt(algorithm(bytes.slice(0, 12), "claake-room-v1"), await importKey(key), bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}
