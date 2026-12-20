import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL("./dist/", import.meta.url);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const release = pathToFileURL(resolve(process.env.FIRMWARE_RELEASE ?? "D:/claude/fpvgate/C3SuperMini/flash") + sep);
const root = await readFile(new URL("index.html", dist), "utf8");
const toolsPage = await readFile(new URL("tools.html", dist), "utf8");
assert(root.includes("FPVZasechka") && root.includes("./tools#install") && root.includes('id="rssi-demo"'));
const expected = {
  c3: {
    chip: "ESP32-C3",
    version: "1.2.5",
    offsets: [0, 0x8000, 0x10000],
    mergedHash: "889331b01b4afd563c7a6fbcbc96525af664ce194b989d3c873f9258e4d6574b",
  },
  c5: {
    chip: "ESP32-C5",
    version: "1.2.5-zasechka+c5supermini",
    offsets: [0x2000, 0x8000, 0xf000, 0x20000],
    mergedHash: "3407fc74d41c8485476f201c4d77d2a49c9756b77ec70ee722fe88f6b159b901",
  },
};

for (const [id, board] of Object.entries(expected)) {
  const manifestUrl = new URL("firmware/" + id + ".json", dist);
  assert(toolsPage.includes('manifest="./firmware/' + id + '.json"'));
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  assert.equal(manifest.version, board.version);
  const [build] = manifest.builds;
  assert.equal(build.chipFamily, board.chip);
  assert.deepEqual(build.parts.map(part => part.offset), board.offsets);
  const merged = await readFile(new URL("FPVZasechka-" + id.toUpperCase() + "-SuperMini.bin", release));
  assert.equal(digest(merged), board.mergedHash);
  for (const [index, part] of build.parts.entries()) {
    const bytes = await readFile(new URL(part.path, manifestUrl));
    const slice = merged.subarray(part.offset, part.offset + bytes.length);
    if (index === 0) {
      // The merged image may have a flash header and digest patched by esptool.
      assert.equal(bytes[0], 0xe9);
      assert.deepEqual(slice.subarray(24, -32), bytes.subarray(24, -32));
    } else {
      assert.deepEqual(slice, bytes);
    }
  }
}

for (const asset of ["site.css", "serial.js", "c5/assets/mark.png", "c5/brand.css", "c5/c5mk-link.js"]) {
  assert((await readFile(new URL(asset, dist))).length > 0);
}
const dashboard = await readFile(new URL("c5/index.html", dist), "utf8");
assert(dashboard.includes("../tools#install") && dashboard.includes('id="advToggle"'));

function element() {
  return {
    children: {},
    textContent: "",
    addEventListener(name, callback) { this.children[name] = callback; },
  };
}
const elements = Object.fromEntries(
  ["serial-status", "serial-output", "serial-connect", "serial-clear", "installer-status"].map(id => [id, element()]),
);
const installer = element();
let stream, closed;
const port = {
  async open(options) { assert.equal(options.baudRate, 115200); },
  readable: new ReadableStream({ start(controller) { stream = controller; } }),
  async close() { closed = true; },
};
const script = new Script(await readFile(new URL("serial.js", dist), "utf8"), {
  importModuleDynamically: async () => { throw Error("module intentionally unavailable in test"); },
});
script.runInNewContext({
  document: {
    getElementById: id => elements[id],
    querySelectorAll: () => [installer],
  },
  navigator: { serial: { requestPort: async () => port } },
  window: { isSecureContext: true },
  TextDecoder,
});
await elements["serial-connect"].children.click();
assert.equal(installer.disabled, true);
stream.enqueue(new TextEncoder().encode("FPVZasechka-C3 готов"));
await new Promise(resolve => setImmediate(resolve));
assert.equal(elements["serial-output"].textContent, "FPVZasechka-C3 готов");
await elements["serial-connect"].children.click();
await new Promise(resolve => setImmediate(resolve));
assert.equal(closed, true);
assert.equal(installer.disabled, false);
elements["serial-clear"].children.click();
assert.equal(elements["serial-output"].textContent, "");
console.log("Firmware manifests, binary sections, C5 dashboard and C3 serial lifecycle verified.");
