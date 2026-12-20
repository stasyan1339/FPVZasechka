const status = document.getElementById("serial-status");
const output = document.getElementById("serial-output");
const connect = document.getElementById("serial-connect");
const installStatus = document.getElementById("installer-status");

const compatible = window.isSecureContext && "serial" in navigator;
let session;
let choosing = false;

if (compatible) {
  import("https://cdn.jsdelivr.net/npm/esp-web-tools@10.5.2/dist/web/install-button.js")
    .then(() => { installStatus.hidden = true; })
    .catch(() => {
      installStatus.textContent = "Модуль прошивки не загрузился. Проверь интернет и перезагрузи страницу.";
    });
} else {
  connect.disabled = true;
  status.textContent = "Serial доступен в Chrome или Edge на компьютере.";
  installStatus.textContent = "Для установки через USB открой страницу в Chrome или Edge по HTTPS или на localhost.";
}

function append(text) {
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 16;
  output.textContent = (output.textContent + text).slice(-60000);
  if (atBottom) output.scrollTop = output.scrollHeight;
}

function controls() {
  connect.disabled = !compatible || choosing || !!session?.closing;
  connect.textContent = session ? "Закрыть порт" : "Открыть порт";
  document.querySelectorAll(".install").forEach(button => { button.disabled = !!session || choosing; });
}

async function readLogs(current) {
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await current.reader.read();
      if (done) break;
      append(decoder.decode(value, { stream: true }));
    }
    append(decoder.decode());
    status.textContent = current.closing ? "Порт закрыт" : "Плата отключилась";
  } catch (error) {
    status.textContent = "Чтение остановлено. " + error.message;
  } finally {
    current.reader.releaseLock();
    try { await current.port.close(); } catch { /* Плата могла быть отключена. */ }
    session = undefined;
    controls();
  }
}

connect.addEventListener("click", async () => {
  if (session) {
    session.closing = true;
    controls();
    try { await session.reader.cancel(); } catch { /* Цикл чтения закроет порт. */ }
    return;
  }
  choosing = true;
  controls();
  let port;
  let opened = false;
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    opened = true;
    session = { port, reader: port.readable.getReader(), closing: false };
    status.textContent = "Порт открыт · 115200 бод";
    void readLogs(session);
  } catch (error) {
    if (opened) {
      try { await port.close(); } catch { /* Порт уже закрыт. */ }
    }
    status.textContent = error.name === "NotFoundError" ? "Порт не выбран" : "Не удалось открыть порт. " + error.message;
  } finally {
    choosing = false;
    controls();
  }
});

document.getElementById("serial-clear").addEventListener("click", () => { output.textContent = ""; });

if (typeof fetch === "function") {
  for (const badge of document.querySelectorAll("[data-release]")) {
    fetch(`./firmware/${badge.dataset.release}.json`)
      .then(response => response.ok ? response.json() : null)
      .then(manifest => { if (manifest) badge.textContent = manifest.version === "1.2.5-zasechka+c5supermini" ? "1.2.5" : manifest.version; })
      .catch(() => {});
  }
}
