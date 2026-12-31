// Colector STANDALONE de precios de Falabella Perú — carril datos del proyecto Chanin.
//
// Falabella NO corre VTEX (plataforma custom Next.js + Cloudflare), por eso este colector
// vive aparte de collect.js/vtex.js/config.js y NO los toca. Reutiliza colector/d1-writer.js:
// escribe en la MISMA base D1, mismo esquema, misma lógica de "solo cambios"
// (retailer = 'falabella').
//
// Fuente de datos (verificado 2026-07-13, ver ../../07-decision-falabella.md §2):
//   API JSON del propio front (BFF listing-service), accesible server-side sin evadir nada:
//     GET /s/browse/v1/listing/pe?categoryId=<cat>&categoryName=<n>&pgid=2&pid=<uuid>&page=<n>
//         &zones=<zonas Lima>&latLong=<geo>
//   Params obligatorios: categoryId, pgid=2 (constante = tipo de página listing),
//   pid (id de página VÁLIDO emitido por el servidor — se raspa del HTML de una categoría;
//   un UUID aleatorio es rechazado con 404 "Bad Request"), zones y latLong.
//   La paginación real es el param `page`; `pgid` es constante.
//
// Línea legal (../../02-analisis-competencia.md §6): server-side, sin cuenta, sin evadir
// Cloudflare/CAPTCHAs, rate limit respetuoso, robots.txt honrado (Falabella lo permite:
// "todos los robots son bienvenidos", Disallow vacío salvo carrito/cuenta/checkout).
//
// Uso:
//   node collect-falabella.js                        # todas las categorías, corrida completa
//   node collect-falabella.js --category cat40712    # una sola categoría
//   node collect-falabella.js --max-pages 2          # corrida acotada (prueba)
// Escribe siempre a Cloudflare D1 (el backend SQLite local se retiró el 2026-07-25).
// Requiere CLOUDFLARE_API_TOKEN en el entorno.
import crypto from 'node:crypto';
import { makeD1Writer } from '../d1-writer.js';
import { anotarCupo } from '../cupo.js';
import { skusAGuardar } from './variantes.js';

const RETAILER = 'falabella';
const BASE = 'https://www.falabella.com.pe';

// Categorías (id + nombre) de los segmentos donde el historial importa: tecnología,
// electrohogar y línea blanca (mismo criterio que el colector VTEX). Ids mid-level
// verificados 2026-07-13 contra el sitemap de categorías y el endpoint de listing.
// Ampliable: añadir { id, name } (el id sale de la URL /category/<id>/<slug>).
const CATEGORIES = [
  { id: 'cat760706', name: 'Celulares y Telefonos' },
  // Segunda y no al final: con el cupo de escritura agotado la corrida se corta a mitad de la lista, y el
  // 2026-12-28 se cortó en Moda Hombre sin llegar a los zapatos.
  { id: 'cat1470538', name: 'Zapatos Hombre' }, // añadida 2026-12-27
  { id: 'cat270476', name: 'Tablets' },
  { id: 'cat40712', name: 'Laptops' },
  { id: 'cat50678', name: 'Computadoras' },
  { id: 'cat40695', name: 'Monitores' },
  { id: 'cat3180533', name: 'Impresoras' },
  { id: 'cat6370551', name: 'Televisores Smart TV' },
  { id: 'cat210477', name: 'TV Televisores' },
  { id: 'cat800582', name: 'Audifonos' },
  { id: 'cat800584', name: 'Parlantes Bluetooth' },
  { id: 'cat1830468', name: 'Smartwatch y wearables' },
  { id: 'cat13830464', name: 'Consolas PlayStation' },
  { id: 'cat13830465', name: 'Consolas Nintendo' },
  { id: 'cat780530', name: 'Refrigerador' },
  { id: 'cat780532', name: 'Congeladoras' },
  { id: 'cat780522', name: 'Lavadoras' },
  { id: 'cat780524', name: 'Secadora de ropa' },
  { id: 'cat7180470', name: 'Lavadora Secadora' },
  { id: 'cat40691', name: 'Microondas' },
  { id: 'cat40623', name: 'Hornos Electricos' },
  { id: 'cat40674', name: 'Licuadoras' },
  { id: 'cat6370574', name: 'Aspiradoras' },
  // --- Moda y Hogar (añadidas 2026-07-14 para el feature "Caza Precio", ver ../../04-monetizacion.md).
  // Categorías padre mid-level verificadas contra el listing (devuelven el subárbol completo,
  // por eso no hacen falta las subcategorías). El precio de lista/oferta en moda se comparte
  // entre variantes de talla/color, así que no multiplica precios distintos.
  { id: 'cat4100462', name: 'Moda Mujer' },
  { id: 'cat4100481', name: 'Moda Hombre' },
  { id: 'cat7350564', name: 'Ropa de Ninas' },
  { id: 'cat7350562', name: 'Ropa de Ninos' },
  { id: 'cat7350561', name: 'Ropa de Bebe' },
  { id: 'cat1470548', name: 'Zapatillas' },
  { id: 'cat1470526', name: 'Zapatos Mujer' },
  { id: 'cat40700', name: 'Muebles' },
  { id: 'cat50684', name: 'Dormitorio' },
  { id: 'cat250473', name: 'Colchones' },
  { id: 'cat40474', name: 'Decoracion e Iluminacion' },
  { id: 'cat40538', name: 'Cocina' },
  { id: 'cat50588', name: 'Ropa de Cama' },
  { id: 'cat40485', name: 'Closet' },
  { id: 'cat2020476', name: 'Accesorios de Bano' },
  { id: 'cat40685', name: 'Menaje Cocina' },
];

const SETTINGS = {
  delayMs: 1000,           // pausa entre requests. Era 600; con el filtro de vendedor son ~600 páginas en
                           // vez de ~3,700, así que se puede ir más despacio y tardar mucho menos.
  espera429Ms: 60000,      // si el sitio pide ir más despacio (429) y no dice cuánto: 1, 2 y 3 minutos
  // Esperas antes de volver a pedir las páginas que llegaron sin productos (ver leerPagina). Medido el
  // 2026-12-28: a los 8 s se habían recuperado 3 de 4, y la última, guardada en la caché del sitio, a los 27 s.
  esperasVacia: [15000, 30000, 60000],
  retries: 3,
  retryBaseMs: 2000,       // backoff: 2s, 4s, 8s
  timeoutMs: 30000,
  maxPageHardCap: 150,     // tope de páginas por categoría (~7,200 productos/cat a 48/pág).
                           // Los `count` de Falabella están inflados por marketplace (ej.
                           // "Computadoras 92k" = cables/accesorios/terceros), así que este
                           // tope captura la cabeza real relevante sin perseguir la cola-larga
                           // basura ni disparar el tiempo de corrida. Subir con criterio.
  // SÓLO LO QUE VENDE FALABELLA, Y EN ORDEN FIJO (2026-12-27). Son el filtro "Vendido por" y el orden
  // "Precio de menor a mayor" del propio sitio. Sin ellos el listado perdía productos por dos vías:
  //   · 16 de las 38 categorías pasaban de 150 páginas y se cortaban (de Computadoras se veía el 7%),
  //     casi todo por productos de terceros que d1-writer.js descarta igual.
  //   · el orden por defecto cambia entre página y página: repite unos y omite otros. Medido en
  //     Zapatos Hombre: 1,679 resultados, 1,239 distintos de 1,647. Con filtro y sin orden, 399 de
  //     453; con filtro y orden, 449 de 453.
  // Si Falabella dejara de respetar el filtro no se guarda nada ajeno: el escritor lo sigue mirando.
  filtros: { 'f.derived.variant.sellerId': 'FALABELLA', sortBy: 'derived.price.search,asc' },
  pgid: '2',               // constante: tipo de página "listing" (no es el número de página)
  // Zona Lima + geo (Miraflores). Estáticos: acotan precio/stock a una zona real.
  zones: '912_LIMA_2,OLVAA_81,LIMA_URB1_DIRECTO,URBANO_83,IBIS_19,912_LIMA_1,150101,PERF_TEST,150000',
  latLong: JSON.stringify({ latitude: '-12.0510554271', longitude: '-77.0490377322' }),
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  // pid de respaldo si no se logra raspar uno fresco del HTML (id de página estable observado
  // 2026-07-13; si Falabella lo rota, el raspado dinámico lo reemplaza en la corrida).
  fallbackPid: '799c102f-9b4c-44be-a421-23e366a63b82',
};

const args = process.argv.slice(2);
const argOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const onlyCategory = argOf('--category');
const maxPages = argOf('--max-pages') ? Number(argOf('--max-pages')) : Infinity;
const tope = argOf('--tope') ? Number(argOf('--tope')) : Infinity; // máx. de filas a escribir en D1

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, accept) {
  let lastErr;
  for (let attempt = 0; attempt <= SETTINGS.retries; attempt++) {
    if (attempt > 0) await sleep(SETTINGS.retryBaseMs * 2 ** (attempt - 1));
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': SETTINGS.userAgent, Accept: accept },
        redirect: 'follow',
        signal: AbortSignal.timeout(SETTINGS.timeoutMs),
      });
      if (res.status === 200) return await res.text();
      if (res.status === 429) {
        // Nos piden aflojar: se espera lo que digan (máx. 5 min). El 2026-12-27 los reintentos a los
        // pocos segundos sólo sirvieron para perder 13 categorías seguidas.
        lastErr = Object.assign(new Error(`HTTP 429 en ${url}`), { limitado: true });
        const pedido = Number(res.headers.get('retry-after')) * 1000;
        const espera = Math.min(pedido > 0 ? pedido : SETTINGS.espera429Ms * (attempt + 1), 300000);
        if (attempt < SETTINGS.retries) {
          log(`HTTP 429: espero ${Math.round(espera / 1000)}s`);
          await sleep(espera);
        }
        continue;
      }
      if (res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status} en ${url}`);
        continue; // transitorio: reintentar
      }
      throw Object.assign(new Error(`HTTP ${res.status} en ${url}`), { status: res.status });
    } catch (e) {
      if (e.status === 409) throw e; // "Page not found": es una respuesta, no un fallo
      lastErr = e;
    }
  }
  throw lastErr;
}

const getJson = async (url) => JSON.parse(await fetchText(url, 'application/json'));

// Raspa un pid válido del HTML de una página de categoría. El front embebe la URL del BFF
// con un pid emitido por el servidor; ese pid es aceptado por la API (uno aleatorio no).
async function scrapePid() {
  const seed = CATEGORIES.find((c) => !onlyCategory || c.id === onlyCategory) ?? CATEGORIES[0];
  const url = `${BASE}/falabella-pe/category/${seed.id}/${encodeURIComponent(seed.name.replace(/ /g, '-'))}`;
  try {
    const html = await fetchText(url, 'text/html');
    // El HTML embebe la URL del BFF con los params escapados (& entre ellos), por eso
    // el patrón admite cualquier caracter salvo comilla hasta encontrar el pid.
    const m = html.match(/listing\/pe\?categoryId=[^"]{0,500}?pid=([0-9a-f-]{36})/i);
    if (m) {
      log(`pid raspado del HTML de ${seed.id}: ${m[1]}`);
      return m[1];
    }
    log(`no se halló pid en el HTML de ${seed.id}; uso fallback`);
  } catch (e) {
    log(`fallo raspando pid (${e.message}); uso fallback`);
  }
  return SETTINGS.fallbackPid;
}

function listingUrl(catId, catName, page, pid) {
  const p = new URLSearchParams({
    categoryId: catId,
    categoryName: catName.replace(/ /g, '-'),
    pgid: SETTINGS.pgid,
    pid,
    page: String(page),
    zones: SETTINGS.zones,
    latLong: SETTINGS.latLong,
    ...SETTINGS.filtros,
  });
  return `${BASE}/s/browse/v1/listing/pe?${p.toString()}`;
}

// Pide una página del listado. Devuelve sus datos o:
//   'fin'    esa página no existe (HTTP 409, "Page not found"). Es la ÚNICA señal fiable del final: el total
//            que declara el sitio falla en ambos sentidos. Medido el 2026-12-28: Zapatillas dice 81 páginas y
//            tiene 80; Moda Mujer dice 101 y tiene 102.
//   'ficha'  la categoría tiene un solo producto: el sitio redirige a él y no hay listado.
//   null     la respuesta no sirve y hay que volver a pedirla. Falabella contesta a ratos HTTP 200 con
//            {altUrl: "/falabella-pe"} y sin productos; hasta el 2026-12-28 se tomaba por el final, y ese día
//            una corrida leyó 1 página de 10 en Zapatos Hombre y aun así terminó en 'ok'.
async function leerPagina(cat, page, pid) {
  let data;
  try {
    data = (await getJson(listingUrl(cat.id, cat.name, page, pid))).data ?? {};
  } catch (e) {
    if (e.limitado) throw e;
    if (e.status === 409) return 'fin';
    log(`[${RETAILER}] ${cat.name}, página ${page}: ${e.message.slice(0, 60)}`);
    return null;
  }
  if (data.results?.length) return data;
  return /\/product\//.test(data.altUrl ?? '') ? 'ficha' : null;
}

const toNum = (v) => {
  if (v == null) return null;
  const s = Array.isArray(v) ? v[0] : v; // el precio puede venir como ["1,979"]
  const n = Number(String(s).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

// Normaliza un producto del listing a una fila del esquema `products`/`price_points`.
function normalize(p, categoryName) {
  const byType = {};
  for (const pr of p.prices ?? []) if (pr.type) byType[pr.type] = toNum(pr.price);
  // online = precio internet/evento que paga cualquiera (sin tarjeta); toma el menor si hay dos.
  const online = [byType.internetPrice, byType.eventPrice].filter((x) => x != null);
  const priceOnline = online.length ? Math.min(...online) : null;
  const priceList = byType.normalPrice ?? null; // precio "normal" tachado (lista)
  if (priceOnline == null) return null; // el esquema exige price_online NOT NULL
  // Precio con tarjeta CMR (equivalente a la Oh! de Oechsle): se guarda como teaser JSON.
  const cardTeaser =
    byType.cmrPrice != null
      ? JSON.stringify({ type: 'cmrPrice', price: byType.cmrPrice, label: 'CMR' })
      : null;
  return {
    retailer: RETAILER,
    product_id: String(p.productId ?? ''),
    sku: String(p.skuId ?? p.productId ?? ''),
    name: p.displayName ?? '',
    brand: p.brand ?? '',
    category: categoryName,
    url: p.url ?? '',
    image: p.mediaUrls?.[0] ?? '',
    price_online: priceOnline,
    price_list: priceList,
    card_teaser: cardTeaser,
    // Sin señal fiable de stock en el listing; los items listados son comprables.
    // in_stock = 1 cuando hay precio online válido.
    in_stock: 1,
    // Vendedor. El listing distingue primera parte (FALABELLA_PERU) del marketplace, e incluso
    // Tottus y Sodimac tienen id propio pese a ser del mismo grupo. Sólo rastreamos lo que
    // vende Falabella: el criterio es "el precio que la tienda controla", y el de un seller
    // ajeno no lo es. El filtro se aplica en d1-writer.js.
    seller_ext: p.sellerId ?? null,
    seller_label: p.sellerName ?? null,
  };
}

async function main() {
  const { saveRow, insertRun, flush, maybeFlush, loaded, topeAlcanzado, filasEscritas, conocido, hermanoIgual } =
    await makeD1Writer(['falabella'], { tope });
  log(`BD: Cloudflare D1 (${loaded.toLocaleString('es-PE')} con estado actual)`);

  const cats = CATEGORIES.filter((c) => !onlyCategory || c.id === onlyCategory);
  if (cats.length === 0) {
    log(`categoría --category ${onlyCategory} no está en la lista`);
    return 1;
  }

  const pid = await scrapePid();
  await sleep(SETTINGS.delayMs);

  const t0 = Date.now();
  const stats = { categories: cats.length, products: 0, changes: 0, errors: 0 };
  const seenSkus = new Set();
  let fatal = false;

  for (const cat of cats) {
    if (topeAlcanzado()) break;
    try {
      const guardar = (data) => {
        for (const prod of data.results) {
          const row = normalize(prod, cat.name);
          if (!row || !row.sku) continue;
          if (seenSkus.has(row.sku)) continue; // un producto puede colgar de varias categorías
          seenSkus.add(row.sku);
          stats.products++;
          for (const sku of skusAGuardar(prod, (s) => conocido(RETAILER, s), () => hermanoIgual(row))) {
            seenSkus.add(sku);
            stats.changes += saveRow({ ...row, sku });
          }
        }
      };
      // La primera página dice cuántas hay: sin ella no se puede seguir, así que se insiste aquí mismo.
      let primera = await leerPagina(cat, 1, pid);
      for (const ms of SETTINGS.esperasVacia) {
        if (primera) break;
        await sleep(ms);
        primera = await leerPagina(cat, 1, pid);
      }
      if (primera === 'ficha') {
        log(`[${RETAILER}] ${cat.name} (${cat.id}): un solo producto, sin listado`);
        continue;
      }
      if (!primera?.results) throw new Error('la primera página nunca llegó con productos');
      const { count, perPage } = primera.pagination ?? {};
      const declaradas = count && perPage ? Math.ceil(count / perPage) : Infinity;
      const limite = Math.min(maxPages, SETTINGS.maxPageHardCap);
      guardar(primera);
      let leidas = 1;
      let faltan = [];
      for (let page = 2; page <= limite && !topeAlcanzado(); page++) {
        await sleep(SETTINGS.delayMs);
        const data = await leerPagina(cat, page, pid);
        if (data?.results) { guardar(data); leidas++; continue; }
        // Un "no existe" muy lejos del total declarado no se cree a la primera.
        if (data === 'fin' && (declaradas === Infinity || page >= declaradas * 0.9)) break;
        if (page > declaradas || declaradas === Infinity) break;
        faltan.push(page);
      }
      for (const ms of SETTINGS.esperasVacia) {
        if (!faltan.length || topeAlcanzado()) break;
        await sleep(ms);
        const otraVez = faltan;
        faltan = [];
        for (const page of otraVez) {
          if (topeAlcanzado()) break;
          const data = await leerPagina(cat, page, pid);
          if (data?.results) { guardar(data); leidas++; } else faltan.push(page);
          await sleep(SETTINGS.delayMs);
        }
      }
      log(`[${RETAILER}] ${cat.name} (${cat.id}): ${leidas} páginas, count=${count ?? '?'}`);
      if (faltan.length && !topeAlcanzado()) {
        stats.errors++;
        log(`[${RETAILER}] ERROR en categoría ${cat.name} (${cat.id}): ${faltan.length} páginas nunca llegaron con productos (${faltan.slice(0, 10).join(', ')})`);
      }
      // Volcado incremental: un fallo de escritura cuesta un lote, no la corrida entera.
      await maybeFlush();
    } catch (e) {
      stats.errors++;
      log(`[${RETAILER}] ERROR en categoría ${cat.name} (${cat.id}): ${e.message}`);
      if (e.limitado) {
        log(`[${RETAILER}] el sitio sigue limitándonos: se corta aquí y continúa la próxima corrida`);
        break;
      }
    }
  }

  const duration_ms = Date.now() - t0;
  // 'tope' = corrida incompleta a propósito (ver d1-writer.js).
  const status = topeAlcanzado() ? 'tope' : stats.errors === 0 ? 'ok' : stats.products > 0 ? 'parcial' : 'fallo';
  if (status === 'fallo') fatal = true;
  insertRun({ ts: new Date().toISOString(), retailer: RETAILER, ...stats, duration_ms, status });
  log(
    `[${RETAILER}] FIN ${status}: ${stats.products} SKUs vistos, ${stats.changes} cambios guardados, ` +
      `${stats.errors} errores, ${Math.round(duration_ms / 1000)}s`
  );
  log('Escribiendo cambios a D1…');
  await flush();
  log('D1 actualizado.');
  anotarCupo(filasEscritas());
  return fatal ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  log(`ERROR FATAL: ${e.stack || e.message}`);
  process.exit(1);
});
