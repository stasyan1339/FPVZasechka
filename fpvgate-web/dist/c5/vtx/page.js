import { C5Link, whyNoTransport } from "../c5mk-link.js";
import { mountVtxCheck } from "../vtxpanel.js";

const $ = id => document.getElementById(id);
const link = new C5Link();
mountVtxCheck($("vtxPanel"), link);

function notice(text, err) {
  $("notice").textContent = text || "";
  $("notice").className = "notice" + (err ? " err" : "");
}

link.addEventListener("state", e => {
  const { connected, text } = e.detail;
  $("dot").className = "dot" + (connected ? " ok" : /Connecting/.test(text) ? " busy" : "");
  $("connText").textContent = connected ? "Подключено" : /Connecting/.test(text) ? "Подключаем…" : "Нет подключения";
  $("cardConnect").hidden = $("aboutVtx").hidden = connected;
  $("vtxPanel").hidden = !connected;
  if (connected) { notice(""); link.send("scan on"); }
  else if (!/Connecting|Not connected/.test(text)) notice(text, true);
});
$("btnConnect").onclick = () => link.connect();

if (!link.kind) {
  $("noUsb").textContent = whyNoTransport();
  $("noUsb").hidden = false;
  $("btnConnect").disabled = true;
} else {
  link.watch();
  link.autoConnect();
}
