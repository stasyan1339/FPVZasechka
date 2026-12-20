import { BANDS, BAND_LABEL, MAX_MHZ } from "./c5/c5mk-link.js";

const hdExtra = { E1: 5707, F1: 5740, F2: 5760, F4: 5800 };
const byBand = band => BANDS[band].map((mhz, index) => ({ band, mhz, name: band + (index + 1) }));
const catalog = {
  analog: ["R", "A", "B", "E", "F", "L"].flatMap(byBand),
  hdzero: [
    ...byBand("R"),
    ...Object.entries(hdExtra).map(([name, mhz]) => ({ name, mhz, band: name[0] })),
    ...byBand("L"),
  ],
};

function candidates(system, band, occupied) {
  const unique = new Set();
  return catalog[system].filter(channel => {
    if (channel.mhz > MAX_MHZ || unique.has(channel.mhz) ||
        (band !== "all" && (band === "standard" ? channel.band === "L" : channel.band !== band))) return false;
    unique.add(channel.mhz);
    return true;
  }).map(channel => {
    let nearest = null;
    let gap = Infinity;
    for (const pilot of occupied) {
      const delta = Math.abs(pilot.mhz - channel.mhz);
      if (delta < gap) {
        nearest = pilot;
        gap = delta;
      }
    }
    return { ...channel, gap, nearest };
  }).filter(channel => channel.gap > 0).sort((a, b) => b.gap - a.gap);
}

const form = document.getElementById("channel-planner");
const count = document.getElementById("pilot-count");
const list = document.getElementById("pilot-rows");
const ownSystem = document.getElementById("own-system");
const ownBand = document.getElementById("own-band");
const guard = document.getElementById("guard-mhz");
const results = document.getElementById("channel-results");
const summary = document.getElementById("channel-summary");
const options = document.getElementById("channel-options");
const conflicts = document.getElementById("channel-conflicts");
const rows = [];

function fillBands() {
  const previous = ownBand.value;
  const bands = [...new Set(catalog[ownSystem.value].map(item => item.band))];
  ownBand.replaceChildren(new Option("Все", "all"), new Option("Все без Lowband", "standard"),
    ...bands.map(band => new Option(BAND_LABEL[band], band)));
  if (["all", "standard", ...bands].includes(previous)) ownBand.value = previous;
}

function addRow(number) {
  const element = document.createElement("div");
  element.className = "pilot-row";
  const name = document.createElement("p");
  name.textContent = "Пилот " + number;
  const system = document.createElement("select");
  system.setAttribute("aria-label", name.textContent + ", видеосистема");
  system.add(new Option("Аналог", "analog"));
  system.add(new Option("HDZero", "hdzero"));
  system.add(new Option("Другая · частота вручную", "manual"));
  const channel = document.createElement("select");
  channel.setAttribute("aria-label", name.textContent + ", канал");
  const manual = document.createElement("input");
  manual.type = "number";
  manual.min = "5000";
  manual.max = "6000";
  manual.placeholder = "МГц";
  manual.setAttribute("aria-label", name.textContent + ", частота в МГц");

  function updateChannels() {
    const custom = system.value === "manual";
    const previous = channel.value;
    manual.hidden = manual.disabled = !custom;
    manual.required = custom;
    channel.hidden = channel.disabled = custom;
    channel.required = !custom;
    if (custom) return;
    const available = catalog[system.value];
    channel.replaceChildren(new Option("Выбери канал", ""), ...available.map(item =>
      new Option(item.name + " · " + item.mhz + " МГц", item.name)));
    if (available.some(item => item.name === previous)) channel.value = previous;
  }

  updateChannels();
  system.addEventListener("change", updateChannels);
  element.append(name, system, channel, manual);
  list.append(element);
  return { element, system, channel, manual, number };
}

function updateRows() {
  if (!count.checkValidity()) return;
  const total = count.valueAsNumber;
  while (rows.length > total) rows.pop().element.remove();
  while (rows.length < total) rows.push(addRow(rows.length + 1));
  results.hidden = true;
}

form.addEventListener("input", () => { results.hidden = true; });
count.addEventListener("change", updateRows);
ownSystem.addEventListener("change", fillBands);
form.addEventListener("submit", event => {
  event.preventDefault();
  const occupied = rows.map(({ system, channel, manual, number }) => {
    const selected = system.value === "manual" ? { mhz: manual.valueAsNumber } :
      catalog[system.value].find(item => item.name === channel.value);
    return { ...selected, number };
  });
  const min = guard.valueAsNumber;
  const ranked = candidates(ownSystem.value, ownBand.value, occupied);
  const good = ranked.filter(channel => channel.gap >= min);
  const shown = (good.length ? good : ranked).slice(0, 3);
  summary.textContent = !ranked.length ? "Все частоты выбранной сетки уже заняты." :
    !good.length ? "Нет канала с таким разносом. Ниже ближайшие варианты, в которых возможны помехи." :
    !occupied.length ? "Занятых каналов не указано. Можно выбрать любой канал из этой сетки." :
    "Первый канал дальше остальных от ближайшего пилота.";
  options.replaceChildren(...shown.map(entry => {
    const row = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = entry.name + " · " + entry.mhz + " МГц";
    row.append(title);
    if (entry.nearest) {
      const detail = document.createElement("span");
      detail.textContent = entry.gap + " МГц до пилота " + entry.nearest.number +
        " (" + (entry.nearest.name ? entry.nearest.name + " · " : "") + entry.nearest.mhz + " МГц)";
      row.append(detail);
    }
    return row;
  }));
  const collisions = [];
  occupied.forEach((left, index) => {
    for (const right of occupied.slice(index + 1)) {
      const gap = Math.abs(left.mhz - right.mhz);
      if (gap < min) collisions.push(left.number + " и " + right.number + " · " + gap + " МГц");
    }
  });
  conflicts.hidden = !collisions.length;
  conflicts.textContent = collisions.length ?
    "Уже введённые пилоты ближе выбранного порога: " + collisions.slice(0, 5).join("; ") +
      (collisions.length > 5 ? " и ещё " + (collisions.length - 5) : "") + "." : "";
  results.hidden = false;
});

fillBands();
updateRows();
