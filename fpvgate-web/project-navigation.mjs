const sections = [
  ["Возможности","/#features","/"],
  ["Подбор канала","/channels","/channels"],
  ["Версии","/changelog","/changelog"],
  ["Документация","/guide","/guide"],
  ["Диагностика","/tools#serial"],
];
const diagnostics = [
  ["Сканер C5","/c5/"],["Проверка VTX","/c5/vtx/"],["Таймер кругов C5","/c5/timer/"],
  ["Логи C5","/c5/#logs"],["Serial C3","/tools#serial"],
];
function links(entries,path) {
  return entries.map(([text,href,active])=>'<a href="'+href+'"'+((active||href)===path?' aria-current="page"':'')+'>'+text+'</a>').join("");
}

export function zasechkaNavigation(asset,path) {
  if (!asset.ok || !asset.headers.get("Content-Type")?.includes("text/html")) return asset;
  const tool = path.startsWith("/c5/");
  const primary = links(sections,path);
  const cta = '<a class="button primary compact" href="/tools#install">Прошить платы</a>';
  const main='<div class="shell header-layout"><a class="wordmark" href="/"><img class="mark" src="/assets/mark.png?v=2" width="32" height="32" alt="">FPV<span>Zasechka</span></a><nav class="desktop-nav" aria-label="Основное меню">'+primary+'</nav><details class="mobile-menu"><summary>Меню</summary><nav aria-label="Основное меню">'+primary+'</nav></details>'+cta+'</div>';
  if (tool) {
    return new HTMLRewriter()
      .on("head",{element(el){el.append('<link rel="stylesheet" href="/navigation.css">',{html:true});}})
      .on("header",{element(el){el.before('<div class="site-header tool-site-nav">'+main+'</div><nav class="shell diagnostic-navigation" aria-label="Диагностика">'+links(diagnostics,path)+'</nav>',{html:true});}})
      .on('nav.app-nav a, header nav[aria-label="Receiver tools"]',{element(el){el.remove();}})
      .transform(asset);
  }
  return new HTMLRewriter()
    .on("header.site-header",{element(el){el.setInnerContent(main,{html:true});}})
    .on("nav.serial-links",{element(el){el.setInnerContent(links(diagnostics,path),{html:true});}})
    .transform(asset);
}

const otherSections={
  hdzero:[["Прошивки","/#downloads"],["Возможности","/#features"],["Что нового","/#changelog"],["PNG","/#png"]],
  vifly:[["Сравнение","/#compare"],["Инструкция","/#guide"],["Прошить зарядник","/panel.html#firmware-install"],["USB-панель","/panel.html","/panel"]],
};

export function projectNavigation(asset,project,path,hasReleases) {
  if (!asset.ok || !asset.headers.get("Content-Type")?.includes("text/html")) return asset;
  const items = otherSections[project];
  const entries = hasReleases ? [...items,["Релизы прошивок","/releases"]] : items;
  const nav = '<nav class="public-project-nav" aria-label="Основное меню">'+links(entries,path)+'</nav>';
  return new HTMLRewriter()
    .on("head",{element(el){el.append('<link rel="stylesheet" href="/navigation.css">',{html:true});}})
    .on("header nav",{element(el){el.remove();}})
    .on("body",{element(el){el.prepend(nav,{html:true});}})
    .transform(asset);
}
