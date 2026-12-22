// A discussion in the browser, for someone who does not have Claake. Everything is encrypted with the key of the link.
import { openMessage, sealMessage } from "/seal.js";

const TEXT = {
  fr: {
    title: "Discussion", ask: "Ton prénom, pour que les autres te reconnaissent", join: "Rejoindre", write: "Écris un message…", send: "Envoyer",
    connecting: "Connexion…", online: "Chiffré de bout en bout", offline: "Hors ligne, nouvel essai…",
    closed: "Cette discussion est fermée.", broken: "Ce lien est incomplet. Copie-le en entier, jusqu'au dernier caractère.",
    joined: (name) => `${name} a rejoint la discussion`, claaky: (name) => `Claaky a répondu à ${name}`,
  },
  en: {
    title: "Discussion", ask: "Your first name, so that others recognise you", join: "Join", write: "Write a message…", send: "Send",
    connecting: "Connecting…", online: "End-to-end encrypted", offline: "Offline, trying again…",
    closed: "This discussion is closed.", broken: "This link is incomplete. Copy all of it, down to the last character.",
    joined: (name) => `${name} joined the discussion`, claaky: (name) => `Claaky answered ${name}`,
  },
};
const language = navigator.language.startsWith("fr") ? "fr" : "en";
const t = TEXT[language];
const $ = (id) => document.getElementById(id);
const id = location.pathname.slice(3);
const [key, title = ""] = location.hash.slice(1).split("&");
const saved = JSON.parse(localStorage.getItem(`room:${id}`) ?? "null");
const me = saved ?? { author: crypto.randomUUID(), name: "" };
let socket = null;
let last = 0;
let wait = 1000;

document.documentElement.lang = language;
$("title").textContent = document.title = decodeURIComponent(title) || t.title;
$("ask").textContent = t.ask;
$("join").querySelector("button").textContent = t.join;
$("write").querySelector("button").textContent = t.send;
$("text").placeholder = t.write;
$("text").setAttribute("aria-label", t.write);

function connect() {
  $("state").textContent = t.connecting;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${scheme}://${location.host}/v1/rooms/${id}?after=${last}`);
  let queue = Promise.resolve();
  socket.onmessage = ({ data }) => {
    if (data === "pong") return;
    // One after the other: decryption must not change the order.
    queue = queue.then(() => receive(JSON.parse(data).messages));
  };
  const beat = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), 30_000);
  socket.onopen = () => {
    wait = 1000;
    $("state").textContent = t.online;
    $("join").hidden = Boolean(me.name);
    $("write").hidden = !me.name;
  };
  socket.onclose = async ({ code }) => {
    clearInterval(beat);
    // A refused socket has no reason: ask the address itself.
    const gone = code === 4001 || (await fetch(`/v1/rooms/${id}`).then((answer) => answer.status === 404, () => false));
    if (gone) {
      $("state").textContent = t.closed;
      $("join").hidden = $("write").hidden = true;
      return;
    }
    $("state").textContent = t.offline;
    setTimeout(connect, wait);
    wait = Math.min(wait * 2, 30_000);
  };
}

async function receive(rows) {
  const place = $("messages");
  const atEnd = place.scrollHeight - place.scrollTop - place.clientHeight < 80;
  for (const { n, at, body } of rows) {
    if (n <= last) continue;
    last = n;
    try {
      place.append(view(await openMessage(body, key), at));
    } catch {
      $("state").textContent = t.broken;
    }
  }
  if (atEnd) place.scrollTop = place.scrollHeight;
}

const make = (tag, content = "", className = "") => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(content);
  return node;
};

function view(message, at) {
  if (message.kind === "joined") return make("p", t.joined(message.name), "joined");
  const node = make("article", "", "message");
  const head = make("header", make("strong", message.author === me.author ? me.name : message.name));
  head.append(` · ${new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }).format(at)}`);
  node.append(head);
  if (message.kind === "claaky") {
    if (message.note) node.append(...paragraphs(message.note));
    const card = make("div", make("small", t.claaky(message.name)), "claaky");
    card.append(...paragraphs(message.text));
    node.append(card);
  } else {
    node.append(...paragraphs(message.text));
  }
  return node;
}

/** Paragraphs, lists and bold text. Everything goes through text nodes: a message can never become code. */
function paragraphs(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const item = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)/);
    if (item) {
      const tag = item[1] ? "OL" : "UL";
      if (out.at(-1)?.tagName !== tag) out.push(make(tag));
      out.at(-1).append(inline(make("li"), item[2]));
    } else if (line.trim()) {
      const heading = line.match(/^#+\s+(.*)/);
      out.push(inline(make("p"), heading ? `**${heading[1]}**` : line));
    }
  }
  return out;
}

function inline(node, text) {
  text.split(/\*\*(.+?)\*\*/g).forEach((part, index) => part && node.append(index % 2 ? make("strong", part) : part));
  return node;
}

const send = async (message) => socket.send(await sealMessage({ author: me.author, name: me.name, ...message }, key));

$("join").onsubmit = async (event) => {
  event.preventDefault();
  me.name = $("name").value.trim();
  if (!me.name) return;
  localStorage.setItem(`room:${id}`, JSON.stringify(me));
  await send({ kind: "joined", text: "" });
  $("join").hidden = true;
  $("write").hidden = false;
  $("text").focus();
};
$("write").onsubmit = async (event) => {
  event.preventDefault();
  const text = $("text").value.trim();
  if (!text || socket.readyState !== WebSocket.OPEN) return;
  await send({ kind: "text", text });
  $("text").value = "";
};
$("text").onkeydown = (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || matchMedia("(pointer: coarse)").matches) return;
  event.preventDefault();
  $("write").requestSubmit();
};

if (/^[\w-]{43}$/.test(key)) connect();
else $("state").textContent = t.broken;
