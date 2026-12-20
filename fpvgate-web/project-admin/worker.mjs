import page from "../release-admin.html";
import script from "../release-admin.js.txt";
import css from "../dist/site.css";
import theme from "./theme.css";
import toggleScript from "./toggle.js.txt";

const endpoint = "/admi123n358128u8hg";
const host = "administrator.fpvs.workers.dev";
const projects = {
  pvisual: {title:"PhoneVisual", domain:"pvisual.fpvs.workers.dev", boards:{}},
  zasechka: {title:"FPVZasechka", domain:"zasechka.fpvs.workers.dev", boards:{c3:"ESP32-C3 SuperMini",c5:"ESP32-C5 SuperMini"}},
  hdzero: {title:"HDZero", domain:"hdzero.fpvs.workers.dev", boards:{goggles1:"Goggles 1",goggles2:"Goggles 2",boxpro:"BoxPro"}},
  vifly: {title:"VIFLY WhoopStor", domain:"vifly.fpvs.workers.dev", boards:{whoopstor:"WhoopStor V3"}},
};
const headers = {
  "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff", "X-Frame-Options":"DENY",
  "Referrer-Policy":"no-referrer", "Cross-Origin-Resource-Policy":"same-origin",
  "Cross-Origin-Opener-Policy":"same-origin", "Permissions-Policy":"camera=(), microphone=(), geolocation=(), usb=()",
  "Strict-Transport-Security":"max-age=31536000", "X-Robots-Tag":"noindex, nofollow",
  "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const reply = (body,status=200,type="text/plain; charset=utf-8",extra={}) =>
  new Response(body,{status,headers:{...headers,"Content-Type":type,...extra}});
const error = (text,status) => reply(JSON.stringify({error:text}),status,"application/json; charset=utf-8");
const reads = new Set(["/versions","/site-state","/training"]);
const writes = new Set(["/site-state","/publish","/training","/training/check","/training/delete"]);

async function authenticated(request, secret) {
  const given = request.headers.get("Authorization");
  if (!secret || secret.length < 32 || !given || given.length > 256) return false;
  const encoder = new TextEncoder();
  const [a,b] = await Promise.all([given,"Basic "+btoa("admin:"+secret)].map(value =>
    crypto.subtle.digest("SHA-256",encoder.encode(value))));
  return crypto.subtle.timingSafeEqual(a,b);
}

function projectPage(project) {
  const {title, domain, boards} = projects[project];
  const nav = Object.entries(projects).map(([id,item]) =>
    '<a class="button secondary" href="/'+id+'"'+(id===project?' aria-current="page"':'')+'>'+item.title+'</a>').join("");
  const options = Object.entries(boards).map(([key,label])=>'<option value="'+key+'">'+label+'</option>').join("");
  const html = page.replaceAll(endpoint,"/api/"+project)
    .replace('/api/'+project+'/release.js','/app.js?project='+project)
    .replace(/<img class="mark"[^>]*>/,"").replace(/<link rel="icon"[^>]*>/,"")
    .replace("Админка — FPVZasechka","Проекты Stasyan1339")
    .replace('<h1>Добро пожаловать, admin</h1>', '<h1>Проекты Stasyan1339</h1><p>Добро пожаловать, admin</p><nav class="project-nav" aria-label="Проекты">'+nav+'</nav>')
    .replace('FPV<span>Zasechka</span>',title)
    .replace(/<label id="local-password".*?<\/label>/,"")
    .replace(/(<select name="board">).*?(<\/select>)/,"$1"+options+"$2")
    .replace('href="/changelog"','href="https://'+domain+(project==="zasechka"?"/changelog":"/releases")+'"')
    .replace('href="/site.css"','href="/style.css"')
    .replace("Версия из бинарника",project==="zasechka"?"Версия из бинарника":"Версия релиза");
  if (project === "zasechka") return html;
  return html.slice(0,html.indexOf('<div id="cloud-admin"')) + `
    <section class="card admin-section admin-state">
      <div><h2>Публичный сайт</h2><p id="site-status" role="status">Проверяем состояние…</p></div>
      <button class="button secondary" type="button" id="site-toggle" data-project="${project}" disabled>Переключить сайт</button>
    </section>
  </main></body></html>`;
}

export default {
  async fetch(request,env) {
    const url = new URL(request.url);
    if (url.hostname !== host) return error("Страница не найдена.",404);
    if (!await authenticated(request,env.ADMIN_PASSWORD)) {
      const probe = await env.AUTH_LIMIT?.limit({key:request.headers.get("CF-Connecting-IP") || "unknown"});
      if (probe && !probe.success) return error("Слишком много попыток. Попробуй позже.",429);
      return reply("Требуется вход администратора.",401,"text/plain; charset=utf-8",{"WWW-Authenticate":'Basic realm="Stasyan1339", charset="UTF-8"'});
    }
    const path = url.pathname;
    const method = request.method;
    const route = path.match(/^\/api\/(zasechka|hdzero|vifly|pvisual)(\/.*)$/);
    if (route) {
      const [,project,action] = route;
      if (project !== "zasechka" && action !== "/site-state") return error("Страница не найдена.",404);
      if (!(method==="GET" && reads.has(action)) && !(method==="POST" && writes.has(action))) return error("Запрос не поддерживается.",405);
      const target = new URL(endpoint+action,"https://internal.invalid");
      const init = {method,headers:{"X-Project":project}};
      if (method==="POST") {
        if (request.headers.get("Origin")!==url.origin || ![null,"same-origin"].includes(request.headers.get("Sec-Fetch-Site"))) return error("Запрос должен идти из этой админки.",403);
        if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") return error("Нужен JSON.",415);
        const size = Number(request.headers.get("Content-Length"));
        const limit = action==="/publish" ? (project==="zasechka" ? 6 : 17)*1024*1024 : 512*1024;
        if (!Number.isSafeInteger(size) || size<1 || size>limit) return error("Недопустимый размер запроса.",413);
        if (project !== "zasechka") {
          const input = await request.json().catch(()=>null);
          if (!["live","off"].includes(input?.mode)) return error("Выбери включение или отключение.",400);
          init.body=JSON.stringify({mode:input.mode});
        } else {
          init.body = request.body;
        }
      }
      const store = env.RELEASES.get(env.RELEASES.idFromName(project==="zasechka"?"firmware":project));
      const result = await store.fetch(new Request(target,init));
      return reply(result.body,result.status,result.headers.get("Content-Type"));
    }
    if (method!=="GET") return error("Метод не поддерживается.",405);
    if (path==="/") return reply(null,302,"text/plain",{"Location":"/zasechka"});
    if (path==="/style.css") return reply(css+"\n"+theme,200,"text/css; charset=utf-8");
    if (path==="/app.js") {
      const project=url.searchParams.get("project");
      if (!Object.hasOwn(projects,project)) return error("Проект не найден.",404);
      if (project !== "zasechka") return reply(toggleScript,200,"text/javascript; charset=utf-8");
      const limits = 4;
      const code=script.replaceAll(endpoint,"/api/"+project)
        .replace("4 * 1024 * 1024",limits+" * 1024 * 1024").replace("до 4 МБ","до "+limits+" МБ")
        .replace('versions.textContent = `C3 · ${versionsByBoard.c3}  /  C5 · ${versionsByBoard.c5}`;','versions.textContent = Object.entries('+JSON.stringify(projects[project].boards)+').map(([id,name])=>[name,versionsByBoard[id] || "—"].join(" · ")).join(" / ");');
      return reply(code,200,"text/javascript; charset=utf-8");
    }
    if (Object.hasOwn(projects,path.slice(1))) return reply(projectPage(path.slice(1)),200,"text/html; charset=utf-8");
    return error("Страница не найдена.",404);
  },
};
