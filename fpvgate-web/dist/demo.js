const canvas = document.getElementById("rssi-demo");
const preview = document.getElementById("rssi-preview");
const lanes = [
  { channel:"R1 · 5658 МГц", enter:72, exit:58, peaks:[5.5,13,22,28], color:"#d6fb56" },
  { channel:"R4 · 5769 МГц", enter:67, exit:51, peaks:[4,10.5,18.5,26], color:"#c2e9be" },
];
let selected = 0;

function signal(lane, time) {
  const noise = Math.sin(time*8)*1.8 + Math.sin(time*28)*1.2 + Math.cos(time*3.1)*1.4;
  return 36 + noise + lane.peaks.reduce((value, peak) => value + 53*Math.exp(-((time-peak)**2)*2.5), 0);
}

function drawChart(canvas, lane, start, end, ticks, compact = false) {
  const context = canvas.getContext("2d");
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height || !context) return;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  context.setTransform(scale,0,0,scale,0,0);
  const pad = 35, right = width-17, top = 14, bottom = height-26;
  const x = t => pad + (t-start)*(right-pad)/(end-start);
  const y = r => bottom - r*(bottom-top)/100;
  context.font = "11px system-ui";
  context.fillStyle = "#a9b3a5";
  context.strokeStyle = "#334033";
  for (const tick of [0,25,50,75,100]) {
    context.beginPath();
    context.moveTo(pad,y(tick)); context.lineTo(right,y(tick)); context.stroke();
    context.fillText(String(tick),8,y(tick)+3);
  }
  for (const tick of ticks) {
    context.fillText(tick+"с",x(tick)-3,bottom+17);
  }
  for (const [level,color] of [[lane.enter,"#d1a950"],[lane.exit,"#829c75"]]) {
    context.strokeStyle=color;
    context.setLineDash([6,3]);
    context.beginPath(); context.moveTo(pad,y(level)); context.lineTo(right,y(level)); context.stroke();
  }
  context.setLineDash([]);
  const count = (end - start) * 20;
  const points = Array.from({length:count+1}, (_,i) => [x(start+i/20), y(signal(lane,start+i/20))]);
  context.beginPath();
  points.forEach(([px,py],i)=>i ? context.lineTo(px,py) : context.moveTo(px,py));
  context.strokeStyle=lane.color;
  context.lineWidth=2;
  context.stroke();
  context.lineTo(right,bottom); context.lineTo(pad,bottom); context.closePath();
  if (compact) return;
  const fill=context.createLinearGradient(0,top,0,bottom);
  fill.addColorStop(0,"#b8e14732"); fill.addColorStop(1,"#b8e14704");
  context.fillStyle=fill; context.fill();
}

function draw() {
  const lane = lanes[selected];
  drawChart(canvas, lane, 0, 30, [0,5,10,15,20,25,30]);
  if (preview) drawChart(preview, lanes[0], 2, 9, [2,4,6,8], true);
  document.getElementById("demo-channel").textContent=lane.channel;
  document.getElementById("demo-threshold").textContent="Вход "+lane.enter+" · Выход "+lane.exit;
}

const buttons = [...document.querySelectorAll(".demo-tab")];
for (const button of buttons) button.addEventListener("click", () => {
  selected = Number(button.dataset.pilot);
  buttons.forEach(b => b.setAttribute("aria-pressed", String(b === button)));
  draw();
});
if ("ResizeObserver" in window) {
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  if (preview) observer.observe(preview);
}
else window.addEventListener("resize",draw);
draw();
