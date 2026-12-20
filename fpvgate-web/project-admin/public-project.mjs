import { projectNavigation } from "../project-navigation.mjs";
import navCSS from "./navigation.css";
import { unavailable } from "../maintenance.mjs";
import css from "../dist/site.css";

const escape = text => String(text).replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
const csp = "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
function response(body,type="text/html; charset=utf-8",status=200,extra={}) {
  return new Response(body,{status,headers:{
    "Content-Type":type,"Content-Security-Policy":csp,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
    "X-Frame-Options":"DENY","Referrer-Policy":"no-referrer",...extra,
  }});
}
const isResult = path => ["/rotorhazard","/rotorhazard/","/rotorhazard/style.css","/rotorhazard/mark.png"].includes(path);

export function publicProject(project,title,boards) {
  return {
    async fetch(request,env) {
      const url = new URL(request.url);
      const path=url.pathname;
      if (request.method!=="GET" && request.method!=="HEAD") return response("Method not allowed","text/plain",405);
      const store=env.RELEASES.get(env.RELEASES.idFromName(project));
      const internal=(route)=>store.fetch(new Request(new URL(route,url),{headers:{"X-Project":project}}));
      const mode=(await internal("/internal/site-state")).headers.get("X-Site-Mode");
      if (mode!=="live" && !(mode==="rotorhazard" && isResult(path))) {
        const result=unavailable(escape(title));
        return request.method==="HEAD" ? new Response(null,result) : result;
      }
      let result;
      if (path==="/rotorhazard/") {
        url.pathname="/rotorhazard";
        return Response.redirect(url,308);
      }
      if (path==="/navigation.css") result=response(navCSS,"text/css; charset=utf-8");
      else if (path==="/rotorhazard") result=await internal(path+url.search);
      else if (path==="/rotorhazard/style.css" || path==="/project-style.css") result=response(css,"text/css; charset=utf-8");
      else if (path==="/rotorhazard/mark.png") result=await env.ASSETS.fetch(new Request(new URL("/project-mark.png",url)));
      else if (path==="/releases") {
        const list=await (await internal("/internal/releases")).json();
        const cards=list.map(item=>'<article class="card"><h2>'+escape(boards[item.board]||item.board)+' · '+escape(item.version)+'</h2><p>'+escape(item.notes).replace(/\r?\n/g,"<br>")+'</p><div class="actions"><a class="button primary" href="/release-file/'+escape(item.digest)+'.bin" download>Скачать BIN</a></div></article>').join("");
        result=response('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Релизы — '+escape(title)+'</title><link rel="stylesheet" href="/project-style.css"><body><main class="shell subpage"><a href="/">← '+escape(title)+'</a><h1>Релизы прошивок</h1><div class="release-list">'+(cards||'<p class="muted">Новых релизов пока нет.</p>')+'</div></main></body></html>');
      }
      else if (/^\/release-file\/[a-f0-9]{64}\.bin$/.test(path)) {
        const binary=await internal(path.replace("/release-file/","/firmware/releases/"));
        result=binary.ok?response(binary.body,"application/octet-stream",200,{"Content-Disposition":'attachment; filename="firmware.bin"'}):binary;
      }
      else {
        const asset=await env.ASSETS.fetch(request);
        if (request.method!=="GET" || !asset.ok || !asset.headers.get("Content-Type")?.includes("text/html")) return asset;
        result=asset;
      }
      if (request.method==="HEAD") return new Response(null,result);
      if (result.ok && result.headers.get("Content-Type")?.includes("text/html") && mode==="live") {
        const releases=await (await internal("/internal/releases")).json();
        return projectNavigation(result,project,path,releases.length>0);
      }
      return result;
    },
  };
}
