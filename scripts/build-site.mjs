import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

// index.html is the storefront source. Pages publishes only the generated dist directory.
const origin = 'https://vyleee.com';
const output = 'dist';
const source = readFileSync('index.html', 'utf8');
const settings = JSON.parse(readFileSync('config/tienda.json', 'utf8'));
const scripts = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
const styles = source.match(/<style>([\s\S]*?)<\/style>/);
if (scripts.length !== 4 || !styles) throw new Error('No se reconoce la estructura del HTML de Vyleé.');

const isText = value => typeof value === 'string' && Boolean(value.trim());
const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(value).toJSON()?.slice(0, 10) === value;
const { seo: seoSettings, promotions } = settings;
if (!Array.isArray(seoSettings?.alternateNames) || !seoSettings.alternateNames.every(isText)
  || !seoSettings.pages || Array.isArray(seoSettings.pages) || typeof seoSettings.pages !== 'object') {
  throw new Error('Revisa los nombres alternativos y las páginas en config/tienda.json.');
}
for (const [path, info] of Object.entries(seoSettings.pages)) {
  if (!info || !isText(info.title) || !isText(info.description)
    || ['heading', 'intro'].some(key => info[key] !== undefined && !isText(info[key]))) {
    throw new Error(`Revisa el título, la descripción o el texto de ${path}.`);
  }
}

// The public storefront uses these rules and the existing checkout validation in Lima time.
if (!Array.isArray(promotions)) throw new Error('Configura las promociones como una lista.');
const promotionCodes = new Set();
for (const promo of promotions) {
  if (!isText(promo?.code) || promo.code !== promo.code.trim().toUpperCase() || promo.code.length > 32
    || !Number.isInteger(promo.percent) || promo.percent < 1 || promo.percent > 100
    || typeof promo.active !== 'boolean' || (promo.demo !== undefined && typeof promo.demo !== 'boolean')
    || (promo.startDate !== undefined && !isDate(promo.startDate))
    || (promo.endDate !== undefined && !isDate(promo.endDate))
    || (promo.startDate && promo.endDate && promo.startDate > promo.endDate)
    || promotionCodes.has(promo.code)) {
    throw new Error('Hay una promoción inválida o repetida en config/tienda.json.');
  }
  promotionCodes.add(promo.code);
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const json = value => JSON.stringify(value).replace(/</g, '\\u003c');
const routeUrl = route => route === '/' ? '/' : `${route}/`;
const absolute = path => new URL(path, origin).href;

function replaceRequired(input, anchor, replacement) {
  if (!input.includes(anchor)) throw new Error(`No se encontró el punto de integración: ${anchor.slice(0, 120)}`);
  return input.replace(anchor, () => replacement);
}

function write(path, content) {
  const file = join(output, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function asset(name, extension, content) {
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  const path = `assets/${name}.${hash}.${extension}`;
  write(path, content);
  return `/${path}`;
}

rmSync(output, { recursive: true, force: true });
const media = new Map();
const extensions = { 'image/webp': 'webp', 'application/pdf': 'pdf', 'font/woff': 'woff' };

function publishMedia(name, uri) {
  if (media.has(uri)) return media.get(uri);
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(uri);
  if (!match || !extensions[match[1]] || !/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`Formato de recurso inesperado: ${name}`);
  }
  const path = asset(name, extensions[match[1]], Buffer.from(match[2], 'base64'));
  media.set(uri, path);
  return path;
}

const data = scripts[0].replace(/window\.(VYLEE_ASSETS|VYLEE_FILES) = (\{[^\n]+\});/g, (_, key, object) => {
  const assets = Object.fromEntries(Object.entries(JSON.parse(object)).map(([name, uri]) => [name, publishMedia(name, uri)]));
  return `window.${key} = ${json(assets)};`;
});

function externalizeInlineMedia(markup) {
  return markup.replace(/data:(?:image\/webp|font\/woff);base64,[A-Za-z0-9+/=]+/g, uri => publishMedia('vylee', uri));
}

const css = asset('tienda', 'css', externalizeInlineMedia(styles[1]));
const promotionBlock = data.match(/^  promotions: \[(?:[^\n]*?\],|\s*\n[\s\S]*?^  \],)/m)?.[0];
if (!promotionBlock) throw new Error('No se encontró la configuración de promociones del HTML.');
const catalogCopy = seoSettings.pages['/lenceria'];
const dataCode = [
  replaceRequired(data, promotionBlock, `  promotions: ${json(promotions)},`),
  scripts[1], scripts[2],
  `window.VYLEE_CATALOG_COPY = ${json({ heading: catalogCopy?.heading, intro: catalogCopy?.intro })};`,
].join('\n');
const renderAt = '  function render(moveFocus = false, keepScroll = false) {';
const routeAt = scripts[3].indexOf(renderAt);
const contentAt = scripts[3].indexOf('    let content, title;', routeAt);
const markupAt = scripts[3].indexOf('    main.innerHTML = ', contentAt);
if (routeAt < 0 || contentAt < 0 || markupAt < 0) throw new Error('No se encontró el renderizado de las vistas.');

// Reuse the storefront's own templates and data for both the server HTML and browser views.
let app = scripts[3].slice(0, routeAt)
  + '  function pageContent(path, params) {\n'
  + scripts[3].slice(contentAt, markupAt)
  + '    return { content, title, mapRoute, week, product };\n  }\n\n'
  + scripts[3].slice(routeAt, contentAt)
  + '    const { content, title, mapRoute, week, product } = pageContent(path, params);\n'
  + scripts[3].slice(markupAt);

app = replaceRequired(app, '    const availableTypes = allowed.filter(category => available.some(product => product.type === category));',
  `    const catalogCopy = current.path === '/lenceria' ? window.VYLEE_CATALOG_COPY : null;
    const availableTypes = allowed.filter(category => available.some(product => product.type === category));`);
app = replaceRequired(app, `      <header class="map-title"><h1>\${esc(current.label)}</h1></header>
      \${catalogContent}`, `      <header class="map-title"><h1>\${esc(catalogCopy?.heading || current.label)}</h1>
        \${catalogCopy?.intro ? '<p class="muted">' + esc(catalogCopy.intro) + '</p>' : ''}</header>
      \${catalogContent}`);
app = replaceRequired(app, '    return `<span class="piece-shot ${format}" data-piece="${esc(file)}">${image(file, product.name)}</span>`;',
  '    return `<span class="piece-shot ${format}" data-piece="${esc(file)}">${image(file, imageInfo[file]?.alt || product.name)}</span>`;');

app = replaceRequired(app, '  function getRoute() {', String.raw`  function routeHref(route) {
    const value = route.startsWith('#/') ? route.slice(1) : route;
    const split = value.indexOf('?');
    const path = (split < 0 ? value : value.slice(0, split)).replace(/\/+$/, '');
    return path + '/' + (split < 0 ? '' : value.slice(split));
  }

  function realLinks(markup) {
    return markup.replace(/href="#(\/[^"\s]*)"/g, (_, path) => 'href="' + routeHref(path) + '"');
  }

  function getRoute() {`);
app = replaceRequired(app, "const raw = location.hash.startsWith('#/') ? location.hash.slice(1) : '/';",
  "const raw = location.hash.startsWith('#/') ? location.hash.slice(1) : location.pathname + location.search;");
app = replaceRequired(app, "const cleanPath = path.replace(/\\/+$/, '') || '/';",
  String.raw`const cleanPath = path.replace(/\/index\.html$/, '/').replace(/\/+$/, '') || '/';`);
app = replaceRequired(app, "      '/catalogo': '/lenceria',", "      '/inicio/portada': '/',\n      '/catalogo': '/lenceria',");
app = replaceRequired(app, `  function navigate(hash) {
    if (location.hash === hash) render(true);
    else location.hash = hash;
  }`, `  function navigate(route) {
    const next = routeHref(route);
    if (location.pathname + location.search !== next || location.hash) history.pushState(null, '', next);
    closeNav();
    render(true);
  }`);
app = replaceRequired(app, "    url.search = '';\n    url.hash = productPath(product);\n    return url.href;",
  '    return new URL(routeHref(productPath(product)), url.origin).href;');
app = replaceRequired(app, '${content}</div>`;\n    document.title = `${title} | ${shop.name}`;',
  '${realLinks(content)}</div>`;\n    updateSeo(path, params, title);');
app = app.replaceAll("link.getAttribute('href') === '#' + path", "link.getAttribute('href') === routeHref(path)");
app = replaceRequired(app, '  primaryNav.innerHTML = headerMenu();', String.raw`  function updateSeo(path, params, title) {
    const page = window.VYLEE_SEO[path];
    const filtered = ['buscar', 'q', 'tipo', 'talla', 'orden', 'semana'].some(key => params.has(key));
    document.title = page?.title || title + ' | ' + shop.name;
    document.querySelector('meta[name="robots"]').content = page?.index && !filtered
      ? 'index,follow,max-image-preview:large'
      : 'noindex,follow';
    if (!page) return;
    document.querySelector('meta[name="description"]').content = page.description;
    document.querySelector('link[rel="canonical"]').href = page.canonical;
    for (const [key, value] of Object.entries({ url: page.canonical, title: page.title, description: page.description, image: page.image, 'image:alt': page.imageAlt })) {
      document.querySelector('meta[property="og:' + key + '"]').content = value;
    }
    for (const key of ['title', 'description', 'image']) {
      document.querySelector('meta[name="twitter:' + key + '"]').content = page[key];
    }
    document.querySelector('#vylee-structured-data').textContent = JSON.stringify(page.schema);
  }

  if (typeof window.VYLEE_BUILD === 'function') {
    window.VYLEE_BUILD({
      shop, copy, collections, publicProducts, imageInfo, files: window.VYLEE_ASSETS, sitePages,
      legal, headerMenu: realLinks(headerMenu()), socials: socialLinks(), icon, realLinks,
      page(path) {
        const view = pageContent(path, new URLSearchParams());
        return { title: view.title, content: realLinks(view.content) };
      }
    });
    return;
  }

  primaryNav.innerHTML = realLinks(headerMenu());`);
app = replaceRequired(app, `    const link = event.target.closest('a');
    if (link?.hash.startsWith('#/')) closeNav();
    if (link?.getAttribute('href') === location.hash && location.hash) {
      event.preventDefault();
      render(true);
    }
  });

  document.addEventListener('click', event => {
    if (!header.contains(event.target)) closeNav();
  });`, String.raw`  });

  document.addEventListener('click', event => {
    if (!header.contains(event.target)) closeNav();
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const link = event.target.closest('a[href^="/"]');
    if (!link || link.target || link.hasAttribute('download') || link.origin !== location.origin || link.hash) return;
    const path = link.pathname.replace(/\/+$/, '') || '/';
    if (!Object.hasOwn(window.VYLEE_SEO, path)) return;
    event.preventDefault();
    navigate(link.pathname + link.search);
  });`);
app = replaceRequired(app, String.raw`  window.addEventListener('hashchange', () => {
    closeNav();
    render(true);
  });
  cleanCart();
  render(/^#\/(lenceria|catalogo)\?buscar=1$/.test(location.hash));`, `  function migrateLegacyUrl() {
    if (!location.hash.startsWith('#/')) return;
    const { path, params } = getRoute();
    if (Object.hasOwn(window.VYLEE_SEO, path)) {
      history.replaceState(null, '', routeHref(path + (params.size ? '?' + params : '')));
    }
  }

  window.addEventListener('popstate', () => {
    migrateLegacyUrl();
    if (location.hash && !location.hash.startsWith('#/')) return;
    closeNav();
    render(true);
  });
  cleanCart();
  migrateLegacyUrl();
  render(getRoute().params.has('buscar'));`);

let store;
const context = vm.createContext({
  window: { VYLEE_BUILD: value => { store = value; } },
  document: { querySelector: () => null },
  URLSearchParams,
}, { codeGeneration: { strings: false, wasm: false } });
vm.runInContext(dataCode + '\n' + app, context, { timeout: 4000 });
if (!store?.files?.[store.copy.home.hero] || !store.publicProducts.length) throw new Error('Faltan los datos públicos de la tienda.');

// Editing copy or promotions in the dashboard must not change which storefront URLs can be indexed.
const indexableSections = new Set([
  '/', '/lenceria', '/colecciones', '/nuestra-esencia', '/nuestra-esencia/historia-de-la-marca',
  '/nuestra-esencia/diseno-y-confeccion', '/lenceria/guia-de-tallas', '/diario-vylee/guias-y-cuidados',
  '/universo-vylee/experiencia-nfc', '/contacto',
]);

const collections = new Map(store.collections.map(week => [`/colecciones/${week.id}`, week]));
const products = new Map(store.publicProducts.map(product => [`/producto/${product.slug}`, product]));
const routes = new Set([
  ...store.sitePages.keys(), ...Object.keys(store.legal), ...collections.keys(), ...products.keys(),
  '/universo-vylee/experiencia-nfc', '/carrito', '/favoritos', '/libro-de-reclamaciones',
]);
const views = new Map([...routes].map(path => [path, store.page(path)]));
const seo = {};
const organization = {
  '@type': 'OnlineStore', '@id': `${origin}/#marca`, name: store.shop.name,
  alternateName: seoSettings.alternateNames,
  url: `${origin}/`, logo: absolute(store.files['monograma-vylee']),
  sameAs: store.shop.socials.map(social => social.url),
};
const website = {
  '@type': 'WebSite', '@id': `${origin}/#sitio`, name: store.shop.name,
  alternateName: seoSettings.alternateNames,
  url: `${origin}/`, inLanguage: 'es-PE', publisher: { '@id': organization['@id'] },
};

function productList(items, canonical) {
  return {
    '@type': 'ItemList', '@id': `${canonical}#prendas`,
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem', position: index + 1, name: item.name,
      url: absolute(routeUrl(`/producto/${item.slug}`)),
    })),
  };
}

function breadcrumbs(path, title, product) {
  const parts = [[ '/', 'Inicio' ]];
  const parent = product ? `/colecciones/${product.week}` : path.slice(0, path.lastIndexOf('/'));
  if (parent && views.has(parent)) parts.push([parent, collections.get(parent)?.name || views.get(parent).title]);
  parts.push([path, title]);
  return {
    '@type': 'BreadcrumbList',
    itemListElement: parts.map(([route, label], index) => ({
      '@type': 'ListItem', position: index + 1, name: label, item: absolute(routeUrl(route)),
    })),
  };
}

for (const [path, view] of views) {
  const product = products.get(path);
  const collection = collections.get(path);
  const section = store.sitePages.get(path);
  const custom = seoSettings.pages[path];
  const productTitle = product && `${product.name} · Conjunto de lencería${/\bencaje\b/i.test(product.description) ? ' de encaje' : ''}`;
  const productDescription = product?.description && `${product.name} de ${store.shop.name}. ${product.description}`;
  const title = custom?.title || productTitle || view.title;
  const description = custom?.description || productDescription || collection?.description
    || section?.page?.intro || section?.group?.intro || `${view.title} de ${store.shop.name}.`;
  const homeImage = path === '/' && store.files['portada-inicio'] ? 'portada-inicio' : store.copy.home.hero;
  const imageKey = product?.images[0] || collection?.cover || section?.page?.image || section?.group?.image || homeImage;
  const image = absolute(store.files[imageKey] || store.files[store.copy.home.hero]);
  const imageAlt = store.imageInfo[imageKey]?.alt || product?.name || collection?.title || 'Editorial de Vyleé Lingerie';
  const canonical = absolute(routeUrl(path === '/inicio/portada' ? '/' : path));
  const index = Boolean(indexableSections.has(path) || product || (collection && !collection.upcoming));
  const page = {
    '@type': 'WebPage', '@id': canonical, url: canonical, name: title, description,
    inLanguage: 'es-PE', isPartOf: { '@id': website['@id'] },
    primaryImageOfPage: { '@type': 'ImageObject', url: image },
  };
  const graph = [organization, website, page];
  const catalogItems = path === '/lenceria' ? store.publicProducts
    : collection && !collection.upcoming ? store.publicProducts.filter(item => item.week === collection.id) : [];
  if (catalogItems.length) {
    const list = productList(catalogItems, canonical);
    page['@type'] = 'CollectionPage';
    page.mainEntity = { '@id': list['@id'] };
    graph.push(list);
  }
  if (index && path !== '/') graph.push(breadcrumbs(path, view.title, product));
  if (product && Number.isInteger(product.price) && product.price > 0) {
    page.mainEntity = { '@id': `${canonical}#prenda` };
    graph.push({
      '@type': 'Product', '@id': `${canonical}#prenda`, url: canonical, name: product.name,
      description: product.description || description, image: product.images.map(key => store.files[key]).filter(Boolean).map(absolute),
      sku: product.sku, brand: { '@type': 'Brand', name: store.shop.name },
      offers: { '@type': 'Offer', url: canonical, price: product.price / 100, priceCurrency: 'PEN' },
    });
  }
  seo[path] = {
    canonical, index, image, imageAlt, description,
    title: path === '/' ? `${store.shop.name} | ${title}` : `${title} | ${store.shop.name}`,
    schema: { '@context': 'https://schema.org', '@graph': graph },
  };
}

const dataJs = asset('datos', 'js', dataCode + `\nwindow.VYLEE_SEO = ${json(seo)};\n`);
const shopJs = asset('tienda', 'js', app);
let shell = externalizeInlineMedia(source.replace(styles[0], `<link rel="stylesheet" href="${css}">`)
  .replace(/<script>[\s\S]*?<\/script>/g, ''));
shell = shell.replace('</body>', `  <script defer src="${dataJs}"></script>\n  <script defer src="${shopJs}"></script>\n</body>`);
shell = replaceRequired(shell, 'id="primary-nav" class="primary-nav" aria-label="Navegación principal"></nav>',
  `id="primary-nav" class="primary-nav" aria-label="Navegación principal">${store.headerMenu}</nav>`);
shell = replaceRequired(shell, 'class="header-socials" aria-label="Redes sociales"></nav>',
  `class="header-socials" aria-label="Redes sociales">${store.socials}</nav>`);
shell = store.realLinks(shell.replace(/(<(a|button|span)\b[^>]+data-icon="([a-z-]+)"[^>]*>)(<\/\2>)/g,
  (_, open, tag, name, close) => open + store.icon(name) + close));

function head(info) {
  const { title, description, canonical, index, image, imageAlt, schema } = info;
  return `  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="robots" content="${index ? 'index,follow,max-image-preview:large' : 'noindex,follow'}">
  <link rel="canonical" href="${escapeHtml(canonical)}">
  <meta property="og:site_name" content="${escapeHtml(store.shop.name)}">
  <meta property="og:locale" content="es_PE">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonical)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${escapeHtml(image)}">
  <meta property="og:image:alt" content="${escapeHtml(imageAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${escapeHtml(image)}">
  <script type="application/ld+json" id="vylee-structured-data">${json(schema)}</script>`;
}

const originalMeta = shell.match(/  <title>[^<]*<\/title>\s*<meta name="description"[^>]*>\s*<meta name="robots"[^>]*>/)?.[0];
if (!originalMeta) throw new Error('Faltan las etiquetas de la plantilla HTML.');
for (const [path, view] of views) {
  const tag = path === '/' ? 'home' : 'inner';
  const content = path === '/' ? view.content.replace('alt="Editorial de Vyleé Lingerie"', 'alt="Editorial de Vyleé Lingerie" fetchpriority="high"') : view.content;
  const page = shell.replace(originalMeta, () => head(seo[path]))
    .replace('<body data-tone="dark">', `<body data-tone="dark" data-page="${tag}">`);
  const html = replaceRequired(page, '<main id="contenido" tabindex="-1"></main>',
    `<main id="contenido" tabindex="-1"><div class="view">${content}</div></main>`);
  write(path === '/' ? 'index.html' : `${path.slice(1)}/index.html`, html);
}

const canonicalPages = Object.values(seo).filter(page => page.index);
write('404.html', `<!doctype html><html lang="es-PE"><meta charset="utf-8"><meta name="robots" content="noindex,follow"><title>Página no disponible | ${escapeHtml(store.shop.name)}</title><h1>Página no disponible</h1><p><a href="/">Volver a Vyleé</a> · <a href="/lenceria/">Ver lencería</a></p></html>\n`);
write('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`);
write('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${canonicalPages.map(page => `  <url><loc>${escapeHtml(page.canonical)}</loc></url>`).join('\n')}\n</urlset>\n`);
console.log(`Vyleé: ${views.size} páginas y ${canonicalPages.length} URLs en el sitemap.`);
