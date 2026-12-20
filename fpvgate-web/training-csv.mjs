import { BANDS } from "./dist/c5/c5mk-link.js";

export function trainingChannel(mhz) {
  const aliases = Object.entries(BANDS).flatMap(([band, frequencies]) => {
    const index = frequencies.indexOf(mhz);
    return index < 0 ? [] : [band + (index + 1)];
  });
  if (mhz === 5707) aliases.push("E1");
  return aliases.join(" / ") || "—";
}

export function inspectTraining(input) {
  const csv = input?.csv;
  if (!Array.isArray(csv)) return inspectSingleTraining(input);
  if (!csv.length || csv.length > 32 || csv.some(file => typeof file !== "string") ||
      csv.reduce((size, file) => size + file.length, 0) > 240000)
    throw new Error("Выбери от 1 до 32 CSV, всего до 240 КБ.");
  const formats = csv.map(file => file.match(/^\uFEFF?FPVZasechka;1;([1-4]);([1-9]\d{0,3})(?:\r?\n|$)/))
    .filter(Boolean).map(match => [Number(match[1]), Number(match[2])]);
  const [formatMode, target] = formats[0] ?? [input.formatMode, input.target];
  if (formats.some(([mode, limit]) => mode !== formatMode || limit !== target))
    throw new Error("В CSV для одного вылета должны совпадать формат и лимит гонки.");
  const results = [];
  const pilots = new Set();
  for (const [index, file] of csv.entries()) {
    let entry;
    try {
      entry = inspectSingleTraining({...input, csv:file, formatMode, target});
    } catch (error) {
      throw new Error("CSV №" + (index + 1) + ": " + error.message);
    }
    const names = new Set(entry.results.map(result => result.pilot.trim().toLocaleLowerCase("ru")));
    if ([...names].some(name => pilots.has(name)))
      throw new Error("Один пилот встречается в нескольких CSV. Оставь по одной попытке на пилота.");
    for (const name of names) pilots.add(name);
    results.push(...entry.results);
  }
  if (results.reduce((count, result) => count + result.laps.length, 0) > 2000)
    throw new Error("В одном вылете может быть до 2000 кругов.");
  const {name, date, place = "", notes = ""} = input;
  return {name:name.trim(),date,place:place.trim(),notes:notes.trim(),formatMode:formatMode ?? 0,
    target:target ?? 0,results};
}

function inspectSingleTraining(input) {
  const {name, date, place = "", notes = "", csv} = input ?? {};
  let {formatMode = 0, target = 0} = input ?? {};
  if (typeof name !== "string" || !name.trim() || name.length > 100 ||
      typeof place !== "string" || place.length > 100 || typeof notes !== "string" || notes.length > 1000)
    throw new Error("Укажи название до 100 символов и проверь длину полей.");
  const day = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date+"T00:00:00Z") : null;
  if (!day || !Number.isFinite(+day) || day.toISOString().slice(0,10) !== date)
    throw new Error("Укажи действительную дату тренировки.");
  if (typeof csv !== "string" || !csv || csv.length > 240000)
    throw new Error("Выбери CSV размером до 240 КБ.");
  const lines = csv.replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
  if (lines[0].startsWith("FPVZasechka;")) {
    const metadata = lines.shift().match(/^FPVZasechka;1;([1-4]);([1-9]\d{0,3})$/);
    if (!metadata) throw new Error("Неверная строка формата гонки в CSV.");
    formatMode = Number(metadata[1]);
    target = Number(metadata[2]);
  }
  const timed = formatMode === 1 || formatMode === 4;
  if (![0,1,2,3,4].includes(formatMode) || !Number.isInteger(target) ||
      (formatMode && (target < 1 || target > (timed ? 3600 : 128)))) {
    throw new Error("Укажи длительность от 1 до 3600 секунд или от 1 до 128 кругов.");
  }
  let elapsed;
  if (lines[0]?.startsWith("FPVZasechka-Duration;")) {
    const duration = lines.shift().match(/^FPVZasechka-Duration;(0|[1-9]\d{0,7})$/);
    if (!duration) throw new Error("Неверная фактическая длительность вылета в CSV.");
    elapsed = Number(duration[1]);
  }
  if (lines.shift() !== "Пилот;Частота МГц;Круг;Время мс") throw new Error("Нужен CSV из истории засечки FPVZasechka.");
  if (!lines.length || lines.length > 2000) throw new Error("В CSV должно быть от 1 до 2000 кругов.");
  const pilots = new Map();
  for (const [index,line] of lines.entries()) {
    const row = line.match(/^"((?:[^"]|"")*)";(\d{4});(\d{1,4});(\d{1,9})$/);
    if (!row) throw new Error("Неверный формат в строке " + (index+2) + ".");
    const [, quoted, frequency, number, time] = row;
    const pilot = quoted.replaceAll('""','"').trim() || "Без имени";
    const mhz = Number(frequency), lap = Number(number), ms = Number(time);
    if (mhz < 5000 || mhz > 6000 || !lap || !ms) throw new Error("Проверь частоту и круг в строке " + (index+2) + ".");
    if (!pilots.has(mhz)) pilots.set(mhz,{pilot,mhz,laps:[]});
    const result = pilots.get(mhz);
    if (result.pilot !== pilot || lap !== result.laps.length+1)
      throw new Error("В строке " + (index+2) + " повторяется круг, нарушена нумерация или на частоте два пилота.");
    result.laps.push(ms);
  }
  if (timed && [...pilots.values()].some(pilot =>
      pilot.laps.reduce((sum,ms)=>sum+ms,0) > target*1000 + Math.ceil(pilot.laps.length/2))) {
    throw new Error("Сумма кругов в CSV превышает выбранную длительность гонки.");
  }
  return {name:name.trim(),date,place:place.trim(),notes:notes.trim(),formatMode,target,results:[...pilots.values()].map(result=>({
    ...result, elapsed, channel:trainingChannel(result.mhz), best:Math.min(...result.laps), total:result.laps.reduce((sum,ms)=>sum+ms,0),
  })).sort((a,b)=>a.mhz-b.mhz)};
}

export function trainingFormat(mode, target) {
  if (mode === 1 || mode === 4) {
    const minutes = Math.floor(target / 60);
    const seconds = target % 60;
    const duration = [minutes ? minutes + " мин" : "", seconds || !minutes ? seconds + " с" : ""].filter(Boolean).join(" ");
    return (mode === 1 ? "Больше кругов за " : "Лучший круг за ") + duration;
  }
  if (mode === 2) return "Лучший круг за " + target + " кр.";
  if (mode === 3) return "Сумма времени " + target + " кр.";
  return "Зачёт по кругам";
}

export function rankTraining(training) {
  const mode = training.formatMode || 0;
  const timed = mode < 2 || mode === 4;
  const results = training.results.map(row => {
    const laps = timed ? row.laps : row.laps.slice(0,training.target);
    const total = laps.reduce((sum,ms)=>sum+ms,0);
    const best = laps.length ? Math.min(...laps) : 0;
    return {...row,laps,total,best,complete:timed || laps.length===training.target,score:mode===2||mode===4?best:total};
  });
  const compare = (a,b) => Number(b.complete)-Number(a.complete) ||
    (mode < 2 || !a.complete ? b.laps.length-a.laps.length : 0) || a.score-b.score;
  results.sort(compare);
  let place=0;
  return results.map((item,index)=>{
    if (!index || compare(item,results[index-1])) place=index+1;
    return {...item,place:item.complete?place:null};
  });
}
