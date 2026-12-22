// Opens a shared creation: downloads the encrypted file, decrypts it with the key of the link, shows it.

const TEXT = {
  fr: {
    loading: "Ouverture…", made: "Partagé avec Claake", download: "Télécharger", report: "Signaler",
    gone: "Ce lien n'est plus actif. Demande un nouveau lien à la personne qui te l'a envoyé.",
    broken: "Ce lien est incomplet. Copie-le en entier, jusqu'au dernier caractère.",
    offline: "Impossible d'ouvrir ce lien. Vérifie ta connexion, puis recharge la page.",
  },
  en: {
    loading: "Opening…", made: "Shared with Claake", download: "Download", report: "Report",
    gone: "This link is no longer active. Ask the person who sent it for a new one.",
    broken: "This link is incomplete. Copy all of it, down to the last character.",
    offline: "This link could not be opened. Check your connection, then reload the page.",
  },
};

const PICTURES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));

/** The reverse of `seal` in crates/claakecode-taff/src/share.rs. Fails when the key is not the right one. */
export async function openSealed(bytes, key) {
  const secret = await crypto.subtle.importKey("raw", fromBase64Url(key), "AES-GCM", false, ["decrypt"]);
  const additionalData = new TextEncoder().encode("claake-page-v1");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData }, secret, bytes.slice(12));
  const start = 4 + new DataView(plain).getUint32(0);
  return { name: new TextDecoder().decode(plain.slice(4, start)), content: plain.slice(start) };
}

async function main() {
  const language = navigator.language.startsWith("fr") ? "fr" : "en";
  const t = TEXT[language];
  document.documentElement.lang = language;
  const content = document.getElementById("content");
  const say = (sentence) => (content.querySelector("p").textContent = sentence);
  document.getElementById("made").textContent = t.made;
  say(t.loading);

  const key = location.hash.slice(1);
  let answer;
  try {
    answer = await fetch(`/v1/files${location.pathname}`);
  } catch {
    return say(t.offline);
  }
  if (answer.status === 404) return say(t.gone);
  if (!answer.ok) return say(t.offline);
  let file;
  try {
    file = await openSealed(await answer.arrayBuffer(), key);
  } catch {
    return say(t.broken);
  }
  show(file, content, t);
}

function show({ name, content }, place, t) {
  const extension = name.split(".").pop().toLowerCase();
  const title = name.replace(/\.[^.]+$/, "");
  const save = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([content]));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  };
  document.title = title;
  const download = document.getElementById("download");
  Object.assign(download, { textContent: t.download, hidden: false, onclick: save });
  const report = document.getElementById("report");
  const mail = `subject=${encodeURIComponent("Claake : page à signaler")}&body=${encodeURIComponent(location.origin + location.pathname)}`;
  Object.assign(report, { textContent: t.report, hidden: false, href: `mailto:wilishar@gmail.com?${mail}` });

  if (extension === "html" || extension === "htm") {
    // The page runs in a frame without access to this one, to the network or to any storage.
    const frame = document.createElement("iframe");
    frame.title = title;
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-modals");
    addEventListener("message", (event) => {
      if (event.source === frame.contentWindow && event.data === "ready") frame.contentWindow.postMessage(new TextDecoder().decode(content), "*");
    });
    frame.src = "/frame";
    place.replaceChildren(frame);
  } else if (PICTURES[extension]) {
    const picture = new Image();
    picture.alt = title;
    picture.src = URL.createObjectURL(new Blob([content], { type: PICTURES[extension] }));
    place.replaceChildren(picture);
  } else {
    const card = document.createElement("div");
    card.className = "file";
    const heading = document.createElement("h1");
    heading.textContent = name;
    const button = document.createElement("button");
    Object.assign(button, { type: "button", textContent: t.download, onclick: save });
    card.append(heading, button);
    place.replaceChildren(card);
  }
}

if (globalThis.document) void main();
