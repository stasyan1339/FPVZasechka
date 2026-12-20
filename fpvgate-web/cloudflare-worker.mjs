import { zasechkaNavigation } from "./project-navigation.mjs";
import { unavailable } from "./maintenance.mjs";
import { inspectTraining, trainingChannel, trainingFormat, rankTraining } from "./training-csv.mjs";
import { DurableObject } from "cloudflare:workers";
import initialNotes from "./changelog.json";
import c3 from "./dist/firmware/c3.json";
import c5 from "./dist/firmware/c5.json";

const admin = "/admi123n358128u8hg";
const manifests = { c3, c5 };
const siteModes = ["off", "live", "rotorhazard"];
const resultsAssets = new Map([
  ["/rotorhazard/style.css", "/site.css"],
  ["/rotorhazard/mark.png", "/assets/mark.png"],
]);
const chunkSize = 512 * 1024;
const encoder = new TextEncoder();
const escape = s => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function response(body, type, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Strict-Transport-Security": "max-age=31536000",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
  });
}

function json(data, status) {
  return response(JSON.stringify(data), "application/json; charset=utf-8", status);
}



const flashLifetime = 15 * 60;

function flashKey(secret) {
  return crypto.subtle.importKey("raw", encoder.encode("firmware-session:" + secret),
                                 { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function flashCookie(secret) {
  const expiry = String(Math.floor(Date.now() / 1000) + flashLifetime);
  const mac = await crypto.subtle.sign("HMAC", await flashKey(secret), encoder.encode(expiry));
  return "__Secure-fpv-flash=" + expiry + "." + new Uint8Array(mac).toBase64({ alphabet: "base64url", omitPadding: true }) +
         "; Path=/firmware/; Max-Age=" + flashLifetime + "; Secure; HttpOnly; SameSite=Strict";
}

async function canReadFirmware(request, secret) {
  if (!secret) return false;
  const cookie = request.headers.get("Cookie") ?? "";
  const match = cookie.match(/(?:^|;\s*)__Secure-fpv-flash=(\d{10})\.([A-Za-z0-9_-]{43})(?:;|$)/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  const mac = Uint8Array.fromBase64(match[2], { alphabet: "base64url" });
  return crypto.subtle.verify("HMAC", await flashKey(secret), mac, encoder.encode(match[1]));
}

const demoVideo = "/assets/demo/race-1214.mp4";

async function videoAsset(request, assets) {
  const range = request.headers.get("Range");
  if (request.method !== "GET" || !range || request.headers.has("If-Range")) return assets.fetch(request);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return assets.fetch(request);
  const asset = await assets.fetch(new Request(request.url));
  if (!asset.ok) return asset;
  const bytes = await asset.arrayBuffer();
  const size = bytes.byteLength;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  const headers = new Headers(asset.headers);
  headers.set("Accept-Ranges", "bytes");
  if (!Number.isSafeInteger(start) || start >= size || end < start) {
    headers.set("Content-Range", "bytes */" + size);
    headers.set("Content-Length", "0");
    return new Response(null, {status:416, headers});
  }
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  return new Response(bytes.slice(start, end + 1), {status:206, headers});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === admin || path.startsWith(admin + "/")) {
      return json({error:"Страница не найдена."},404);
    }
    const store = env.RELEASES.get(env.RELEASES.idFromName("firmware"));
    const resultsPage = path === "/rotorhazard" || path === "/rotorhazard/";
    const resultsAsset = resultsAssets.get(path);
    {
      const state = await store.fetch(new URL("/internal/site-state", url));
      const mode = state.headers.get("X-Site-Mode");
      if (mode !== "live" && (mode !== "rotorhazard" || (!resultsPage && !resultsAsset))) {
        const errorPage = unavailable("FPVZasechka");
        return request.method === "HEAD" ? new Response(null, errorPage) : errorPage;
      }
    }
    if ((request.method === "GET" || request.method === "HEAD") && resultsAsset)
      return env.ASSETS.fetch(new Request(new URL(resultsAsset, url), request));
    if ((request.method === "GET" || request.method === "HEAD") && path === "/rotorhazard/") {
      url.pathname = "/rotorhazard";
      return Response.redirect(url, 308);
    }
    if (path === "/tools" && request.method === "GET") {
      const asset = await env.ASSETS.fetch(request);
      if (!asset.ok || !env.RELEASE_ADMIN_PASSWORD) return zasechkaNavigation(asset,path);
      const page = new Response(asset.body, asset);
      page.headers.set("Cache-Control", "private, no-store");
      page.headers.append("Set-Cookie", await flashCookie(env.RELEASE_ADMIN_PASSWORD));
      return zasechkaNavigation(page,path);
    }
    if (path.startsWith("/firmware/") &&
        !await canReadFirmware(request, env.RELEASE_ADMIN_PASSWORD)) {
      return json({ error: "Открой прошивальщик на /tools." }, 404);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Метод не поддерживается." }, 405);
    if (path === "/changelog.html") {
      const canonical = new URL(request.url);
      canonical.pathname = "/changelog";
      return Response.redirect(canonical.toString(), 308);
    }
    let result;
    if (["/rotorhazard", "/changelog"].includes(path) ||
             /^\/firmware\/(?:c[35]\.json|releases\/[a-f0-9]{64}\.bin)$/.test(path)) {
      result = await store.fetch(request);
    } else {
      if (path === demoVideo) return videoAsset(request, env.ASSETS);
      const asset = await env.ASSETS.fetch(request);
      if ((path === "/guide" || path === "/guide.html") && asset.ok) {
        const homepage = new Response(asset.body, asset);
        const policy = homepage.headers.get("Content-Security-Policy");
        if (policy && !/(?:^|;)\s*media-src\b/.test(policy))
          homepage.headers.set("Content-Security-Policy", policy + "; media-src 'self'");
        return zasechkaNavigation(homepage,path);
      }
      if (!path.startsWith("/firmware/")) return request.method === "GET" ? zasechkaNavigation(asset,path) : asset;
      const file = new Response(asset.body, asset);
      file.headers.set("Cache-Control", "private, no-store");
      return file;
    }
    return request.method === "HEAD" ? new Response(null, result) : zasechkaNavigation(result,path);
  },
};

export class FirmwareReleases extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS release (
      id INTEGER PRIMARY KEY, board TEXT NOT NULL, version TEXT NOT NULL,
      notes TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, UNIQUE(board, version)
    )`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS site_setting (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS training (id INTEGER PRIMARY KEY, date TEXT NOT NULL, data TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS image_chunk (
      digest TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(digest, part)
    )`);
  }

  manifest(board) {
    const base = structuredClone(manifests[board]);
    const current = this.sql.exec("SELECT version, digest FROM release WHERE board = ? ORDER BY id DESC LIMIT 1", board).toArray()[0];
    if (current) {
      base.version = current.version;
      base.builds[0].parts.at(-1).path = "releases/" + current.digest + ".bin";
    }
    return base;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/internal/site-state") return new Response(null, {status:204, headers:{"X-Site-Mode":this.siteMode()}});
    if (path === admin + "/site-state") {
      if (request.method === "POST") {
        const input = await request.json().catch(() => null);
        const mode = input?.mode ?? (typeof input?.enabled === "boolean" ? (input.enabled ? "live" : "off") : null);
        const value = siteModes.indexOf(mode);
        if (value < 0) return json({error:"Неверное состояние сайта."},400);
        this.sql.exec("INSERT OR REPLACE INTO site_setting VALUES ('enabled', ?)", value);
      }
      const mode = this.siteMode();
      return json({mode,enabled:mode === "live"});
    }
    if (request.method === "POST" && (path === admin + "/training/check" || path === admin + "/training")) {
      let training;
      try { training = inspectTraining(await request.json()); }
      catch (error) { return json({error:error.message},400); }
      if (path.endsWith("/check")) return json({...training,results:rankTraining(training)});
      this.ctx.storage.transactionSync(() => {
        const id = this.sql.exec("SELECT MAX(COALESCE((SELECT MAX(id) FROM training),0), COALESCE((SELECT value FROM site_setting WHERE key='training-id'),0)) + 1 AS id").one().id;
        this.sql.exec("INSERT INTO training (id,date,data) VALUES (?,?,?)", id, training.date, JSON.stringify(training));
        this.sql.exec("INSERT OR REPLACE INTO site_setting VALUES ('training-id', ?)", id);
      });
      return json({...training,results:rankTraining(training)},201);
    }
    if (path === admin + "/training/delete" && request.method === "POST") {
      const input = await request.json().catch(() => null);
      if (!Number.isSafeInteger(input?.id) || input.id < 1) return json({error:"Неверный номер тренировки."},400);
      const deleted = this.sql.exec("DELETE FROM training WHERE id = ? RETURNING id", input.id).toArray();
      return deleted.length ? json({deleted:true}) : json({error:"Тренировка уже удалена."},404);
    }
    if (path === admin + "/training") {
      return json(this.sql.exec("SELECT id, data FROM training ORDER BY date DESC,id DESC").toArray().map(({id,data})=>{
        const {name,date,place,results} = JSON.parse(data);
        const durations = [...new Set(results.map(row => row.elapsed).filter(Number.isFinite))].sort((a,b) => a-b);
        return {id,name,date,place,durations};
      }));
    }
    const project = {"hdzero":["goggles1","goggles2","boxpro"],"vifly":["whoopstor"]}[request.headers.get("X-Project")];
    if (project && path === admin + "/publish" && request.method === "POST") return this.publishGeneric(request, project);
    if (project && path === admin + "/versions") {
      const current = this.sql.exec("SELECT board,version FROM release WHERE id IN (SELECT MAX(id) FROM release GROUP BY board)").toArray();
      return json(Object.fromEntries(project.map(board => [board,current.find(row => row.board === board)?.version ?? ""])));
    }
    if (project && path === "/internal/releases") {
      return json(this.sql.exec("SELECT board, version, notes, digest FROM release ORDER BY id DESC").toArray());
    }
    if (request.method === "POST" && path === admin + "/publish") return this.publish(request);
    if (path === "/rotorhazard") return this.trainings(new URL(request.url).searchParams);
    if (path === admin + "/versions") return json({ c3: this.manifest("c3").version, c5: this.manifest("c5").version });
    if (path === "/changelog") return this.changelog();
    const board = path.match(/^\/firmware\/(c[35])\.json$/)?.[1];
    if (board) return json(this.manifest(board));
    const digest = path.match(/^\/firmware\/releases\/([a-f0-9]{64})\.bin$/)?.[1];
    if (digest) {
      const parts = this.sql.exec("SELECT bytes FROM image_chunk WHERE digest = ? ORDER BY part", digest).toArray();
      if (parts.length) return response(new Blob(parts.map(part => part.bytes)), "application/octet-stream");
    }
    return json({ error: "Файл не найден." }, 404);
  }

  siteMode() {
    const value = this.sql.exec("SELECT value FROM site_setting WHERE key = 'enabled'").toArray()[0]?.value;
    return siteModes[value] ?? "live";
  }

  trainings(query) {
    const location = query.get("place");
    const day = location === null ? null : query.get("date");
    const placeField = "COALESCE(json_extract(data, '$.place'), '')";
    const placeLabel = place => place || "Без локации";
    const dateLabel = date => date.split("-").reverse().join(".");
    const linkTo = values => escape("/rotorhazard?" + new URLSearchParams(values));
    const format = ms => (ms / 1000).toFixed(3) + " с";
    let entries;
    let navigation = "";
    if (location === null) {
      const places = this.sql.exec(`SELECT ${placeField} AS place, COUNT(*) AS count FROM training GROUP BY 1`).toArray();
      entries = places.sort((a,b) => placeLabel(a.place).localeCompare(placeLabel(b.place),"ru")).map(({place,count}) =>
        `<a class="training training-group" href="${linkTo({place})}"><strong>${escape(placeLabel(place))}</strong><small>Вылетов: ${count}</small></a>`);
    } else {
      navigation = `<nav class="training-nav" aria-label="Разделы"><a href="/rotorhazard">Локации</a> <span>›</span> ${day === null ? escape(placeLabel(location)) : `<a href="${linkTo({place:location})}">${escape(placeLabel(location))}</a> <span>›</span> ${escape(dateLabel(day))}`}</nav>`;
      if (day === null) {
        const days = this.sql.exec(`SELECT date, COUNT(*) AS count FROM training WHERE ${placeField} = ? GROUP BY date ORDER BY date DESC`, location).toArray();
        entries = days.map(({date,count}) => `<a class="training training-group" href="${linkTo({place:location,date})}"><strong>${dateLabel(date)}</strong><small>Вылетов: ${count}</small></a>`);
      } else {
        const flights = this.sql.exec(`SELECT data FROM training WHERE ${placeField} = ? AND date = ? ORDER BY id DESC`, location, day).toArray();
        entries = flights.map(({data}) => this.trainingCard(JSON.parse(data), format));
      }
    }
    const heading = location === null ? "Выбери локацию" : day === null ? "Выбери дату" : "Вылеты";
    return response(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Тренировки — FPVZasechka</title><link rel="icon" href="/rotorhazard/mark.png"><link rel="stylesheet" href="/rotorhazard/style.css"><body class="training-page"><header class="site-header training-header"><div class="shell"><a class="wordmark" href="/rotorhazard"><img class="mark" src="/rotorhazard/mark.png" width="32" height="32" alt="">FPV<span>Zasechka</span></a></div></header><main class="shell subpage"><div class="results-heading"><h1>Результаты тренировок</h1>${navigation}<p class="muted">${heading}</p></div><div class="release-list">${entries.join("") || '<p class="training-empty">Вылетов пока нет.</p>'}</div></main></body></html>`, "text/html; charset=utf-8");
  }

  trainingCard(t, format) {
    const ranked = rankTraining(t);
    const rows = ranked.map(r => {
      const place = r.place ?? "—";
      const laps = r.laps.map(ms => `<span class="lap-chip${ms === r.best ? " lap-best" : ""}">${format(ms)}</span>`).join("");
      return `<tr><td class="training-place" data-label="Место"><strong>${place}</strong>${r.complete ? "" : '<small class="muted">Не финишировал</small>'}</td><th scope="row">${escape(r.pilot)}</th><td data-label="Канал"><span class="training-channel">${trainingChannel(r.mhz)}</span></td><td data-label="Круги">${r.laps.length}</td><td class="lap-best" data-label="Лучший круг">${format(r.best)}</td><td data-label="Сумма кругов">${format(r.total)}</td><td data-label="Время вылета">${r.elapsed === undefined ? "—" : format(r.elapsed)}</td><td data-label="Время по кругам"><div class="lap-chips">${laps}</div></td></tr>`;
    }).join("");
    const lapCount = t.results.reduce((count,r) => count + r.laps.length, 0);
    return `<details class="training">
<summary><span class="training-title"><strong>${escape(t.name)}</strong><small>${t.place ? escape(t.place) + " · " : ""}${t.results.length} пил. · ${lapCount} кр.</small><small>${trainingFormat(t.formatMode,t.target)}</small></span><time datetime="${t.date}">${t.date.split("-").reverse().join(".")}</time></summary>
<div class="training-content">${t.notes ? '<p class="training-note">' + escape(t.notes) + "</p>" : ""}
<div class="table-wrap" tabindex="0" role="region" aria-label="Результаты по пилотам"><table><thead><tr><th scope="col">Место</th><th scope="col">Пилот</th><th>Канал</th><th>Круги</th><th>Лучший круг</th><th>Сумма кругов</th><th>Время вылета</th><th>Время по кругам</th></tr></thead><tbody>${rows}</tbody></table></div></div></details>`;

  }

  changelog() {
    const sections = Object.keys(manifests).map(board => {
      const current = this.manifest(board).version;
      const history = Object.entries(initialNotes[board]).map(([version, notes]) => ({ version, notes }));
      const releases = this.sql.exec("SELECT version, notes FROM release WHERE board = ? ORDER BY id DESC", board).toArray();
      const items = [...releases, ...history.reverse()];
      if (!items.some(item => item.version === current)) items.unshift({ version: current, notes: "" });
      const entries = items.map(({ version, notes }) => {
        const lines = notes.split(/\r?\n/).filter(line => line.trim()).map(line => {
          const content = escape(line).replace(/\bPhoneVisual\b/g,
            '<a href="https://pvisual.fpvs.workers.dev/">PhoneVisual</a>');
          return "<li>" + content + "</li>";
        }).join("");
        const label = version === "1.2.5-zasechka+c5supermini" ? "1.2.5" : version;
        return "<h3>" + escape(label) + "</h3>" + (lines ? "<ul>" + lines + "</ul>" : "<p>Нет записи.</p>");
      });
      return '<section class="release"><h2>ESP32-' + board.toUpperCase() + ' SuperMini</h2>' + entries.join("") + "</section>";
    });
    return response(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="/assets/mark.png?v=2" type="image/png"><title>Версии прошивок — FPVZasechka</title><link rel="stylesheet" href="/site.css">
<header class="site-header"><nav class="shell header-layout"><a class="wordmark" href="/">FPVZasechka</a>
<a href="/channels">Подбор канала</a><a href="/guide">Документация</a><a href="/tools#install">Прошивальщик</a></nav></header>
<main class="shell subpage"><h1>Версии прошивок</h1><p class="lead">Актуальная версия каждой платы указана первой.</p>
<div class="release-list">${sections.join("")}</div></main></html>`, "text/html; charset=utf-8");
  }

  async publishGeneric(request, boards) {
    try {
      const {board, version, notes, image} = await request.json() ?? {};
      if (!boards.includes(board) || typeof version !== "string" ||
          !/^[0-9][A-Za-z0-9.+-]{0,30}$/.test(version) || typeof notes !== "string" ||
          !notes.trim() || notes.length > 4000 || typeof image !== "string" || image.length > 17 * 1024 * 1024)
        return json({error:"Проверь модель, версию, заметки и размер файла."},400);
      const binary = Uint8Array.fromBase64(image, {lastChunkHandling:"strict"});
      if (!binary.length || binary.length > 12 * 1024 * 1024) return json({error:"Нужен непустой BIN до 12 МБ."},400);
      return await this.saveRelease(board, version, notes, binary);
    } catch (error) {
      return json({error:error instanceof SyntaxError ? "Некорректный JSON или бинарник." : "Релиз не записан."},error instanceof SyntaxError ? 400 : 500);
    }
  }

  async saveRelease(board, version, notes, binary) {
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", binary)),
                             byte => byte.toString(16).padStart(2, "0")).join("");
    return this.ctx.storage.transactionSync(() => {
      if (this.sql.exec("SELECT id FROM release WHERE (board = ? AND version = ?) OR digest = ?", board, version, digest).toArray().length) {
        return json({error:"Такая версия уже была опубликована."},409);
      }
      this.sql.exec("INSERT INTO release (board, version, notes, digest) VALUES (?, ?, ?, ?)", board, version, notes.trim(), digest);
      for (let start = 0; start < binary.length; start += chunkSize)
        this.sql.exec("INSERT INTO image_chunk VALUES (?, ?, ?)", digest, start / chunkSize, binary.slice(start, start + chunkSize).buffer);
      return json({board, version},201);
    });
  }

  async publish(request) {
    try {
      const input = await request.json();
      const { board, version, notes, image } = input ?? {};
      if ((board !== "c3" && board !== "c5") || typeof version !== "string" ||
          !/^[0-9][A-Za-z0-9.+-]{0,30}$/.test(version) || typeof notes !== "string" ||
          !notes.trim() || notes.length > 4000 || typeof image !== "string" ||
          image.length > Math.ceil(4 * 1024 * 1024 / 3) * 4) {
        return json({ error: "Проверь плату, версию, заметки и размер файла." }, 400);
      }
      const binary = Uint8Array.fromBase64(image, { lastChunkHandling: "strict" });
      const partUrl = new URL("/firmware/" + board + "/partition-table.bin", request.url);
      const partition = await this.env.ASSETS.fetch(new Request(partUrl));
      if (!partition.ok) return json({ error: "Нет таблицы разделов платы." }, 500);
      const offset = manifests[board].builds[0].parts.at(-1).offset;
      await checkImage(binary, board, version, offset, await partition.arrayBuffer());
      if (version === manifests[board].version || Object.hasOwn(initialNotes[board], version))
        return json({error:"Такая версия уже была опубликована."},409);
      return await this.saveRelease(board, version, notes, binary);
    } catch (error) {
      if (error instanceof InvalidImage || error instanceof SyntaxError) return json({ error: error.message }, 400);
      return json({ error: "Сервер не смог проверить или записать релиз." }, 500);
    }
  }
}

class InvalidImage extends Error {}

export async function checkImage(bytes, board, version, offset, partitions) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const table = new DataView(partitions);
  let limit = 0;
  for (let i = 0; i + 32 <= table.byteLength; i += 32) {
    if (table.getUint16(i, true) === 0x50aa && table.getUint8(i + 2) === 0 && table.getUint32(i + 4, true) === offset) {
      limit = table.getUint32(i + 8, true);
      break;
    }
  }
  if (bytes.length < 288 || bytes.length > limit || bytes[0] !== 0xe9 ||
      view.getUint16(12, true) !== (board === "c3" ? 5 : 23) ||
      view.getUint32(32, true) !== 0xabcd5432 || bytes[1] < 1 || bytes[1] > 16) {
    throw new InvalidImage("Нужен образ приложения для выбранной платы и её таблицы разделов.");
  }
  const embedded = new TextDecoder().decode(bytes.subarray(48, 80)).split("\0")[0];
  if (embedded !== version) throw new InvalidImage("Версия в бинарнике отличается от введённой.");
  let cursor = 24;
  let checksum = 0xef;
  for (let segment = 0; segment < bytes[1]; segment++) {
    if (cursor + 8 > bytes.length) throw new InvalidImage("Повреждён заголовок сегмента.");
    const size = view.getUint32(cursor + 4, true);
    cursor += 8;
    const end = cursor + size;
    if (end > bytes.length || (segment === 0 && size < 256)) throw new InvalidImage("Повреждён сегмент.");
    for (; cursor < end; cursor++) checksum ^= bytes[cursor];
  }
  const padded = Math.floor(cursor / 16) * 16 + 16;
  const hasDigest = bytes[23] === 1;
  if (bytes[23] > 1 || bytes.length !== padded + (hasDigest ? 32 : 0) || bytes[padded - 1] !== checksum) {
    throw new InvalidImage("Проверка контрольной суммы бинарника не прошла.");
  }
  if (hasDigest) {
    const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, padded)));
    if (!actual.every((byte, i) => byte === bytes[padded + i])) throw new InvalidImage("SHA-256 образа не совпадает.");
  }
}
