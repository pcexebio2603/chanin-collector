// Backend de escritura a Cloudflare D1 (para correr el colector en GitHub Actions, sin SQLite
// local). Expone la misma interfaz que el writer local (`saveRow`, `insertRun`) + `flush()`.
// Detección de cambios: en memoria, contra el estado actual que ahora vive en `products`
// (columnas cur_*), no en una tabla `current_prices` aparte.
//
// Escritura INCREMENTAL: se vuelca cada UMBRAL cambios mediante `maybeFlush()`, que el colector
// llama al terminar cada categoría. Antes todo se acumulaba y se escribía en un único flush
// final: el 2026-07-25 ese diseño perdió una corrida entera de 3h26m (16,796 cambios) porque
// la escritura falló al final. Ahora un fallo cuesta como mucho un lote.
import { query, exec, consumo } from './d1-client.js';
import {
  RETAILERS, BY_ID, encodeUrl, encodeImage, encodeCard, aCentimos, precioSano, PRECIO_MAX_CENTIMOS,
  FALABELLA_PRIMERA_PARTE,
} from './schema-v2.js';

const q = (v) => (v == null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'");
const num = (v) => (v == null ? 'NULL' : Number(v));

const UMBRAL = 5000; // cambios acumulados antes de volcar a D1
// Filas que escribe cada cambio, según los índices de la base (contrastado con meta.rows_written el
// 2026-12-28): alta = producto + sus 2 índices + su precio; cambio = producto + precio.
const FILAS_ALTA = 4;
const FILAS_CAMBIO = 2;

// `retailers`: nombres de las tiendas que ESTA corrida va a tocar. El estado se carga sólo para
// ellas, y no para el catálogo entero.
//
// Por qué (2026-09-07): cada proceso cargaba los 913,036 productos de la base, y por corrida hay
// dos procesos (collect.js con las tres VTEX, collect-falabella.js con la suya). Eran 1.83M filas
// leídas por corrida, 3.65M al día — el 73% del cupo diario de D1, que Cloudflare empezó a
// aplicar el 1-sep con un tope de 5M. Como los subconjuntos por tienda parten la tabla, cada
// proceso lee sólo los suyos y el total de la corrida vuelve a ser una sola pasada.
//
// MEDIDO cargando el estado con esta misma función: VTEX 362,644 + falabella 551,055 = 913,699,
// contra las 913,036 que el log reportaba para UN solo proceso. O sea una pasada por corrida en
// vez de dos: 1.83M/día en vez de 3.65M, del 73% del cupo al 37%.
//
// El ahorro depende ENTERAMENTE de que la paginación entre por el índice — el primer intento leía
// diez veces más que no filtrar nada. Ver el comentario de abajo antes de tocar el WHERE.
//
// El parámetro NO es opcional a propósito. Si un proceso guarda filas de una tienda cuyo estado
// no cargó, `prev` sale undefined y el producto se trata como NUEVO: se reinsertaría un
// price_point en cada corrida y el historial quedaría envenenado en silencio. Por eso `saveRow`
// lanza si le llega una tienda que no está en la lista — un fallo ruidoso en vez de datos malos.
//
// `tope`: máximo de FILAS que este proceso puede escribir en D1 (Infinity = sin tope). Existe porque el
// plan Free corta a las 100,000 filas escritas al día y, al cortarse, también deja de responder la
// API pública. Tras los 49 días parados de nov-dic 2026, más de la mitad de una muestra de Plaza Vea
// eran productos nuevos (41%) o precios cambiados (14%): una corrida entera no cabía en el cupo. Lo que no entra NO se pierde: como sólo se
// escribe lo que difiere del estado guardado, la corrida siguiente lo vuelve a encontrar.
export async function makeD1Writer(retailers, { tope = Infinity } = {}) {
  if (!Array.isArray(retailers) || !retailers.length) {
    throw new Error('makeD1Writer(retailers): hay que declarar qué tiendas toca esta corrida');
  }
  const permitidas = new Set(retailers);
  const idsRetailer = retailers.map((r) => {
    if (!RETAILERS[r]) throw new Error(`makeD1Writer: retailer desconocido "${r}"`);
    return RETAILERS[r].id;
  });

  // 1. Estado actual de los productos DE ESAS TIENDAS.
  //
  // Se pagina POR TIENDA con keyset sobre `sku`, que entra por el índice implícito de
  // UNIQUE(retailer, sku). Como el sku es único dentro de cada tienda, no hace falta desempate y
  // la condición queda en una sola comparación: sin OR, el planificador usa el índice.
  //
  // ESTO YA SE HIZO MAL UNA VEZ, el 2026-09-07, y conviene no repetirlo:
  //   · `WHERE retailer IN (...)` paginando por la PK  → 725,294 filas leídas para devolver 3.
  //     El IN sobre retailer no sirve si el orden es por id: escanea la tabla igual.
  //   · keyset por product_id con `(product_id > ? OR (product_id = ? AND id > ?))` → el OR
  //     tumba el índice en cuanto se pagina en profundidad. MEDIDO en producción al día
  //     siguiente: 9,399,614 filas leídas en 38 páginas para devolver 914k, casi el doble de lo
  //     que costaba cargar el catálogo entero. Agotó el cupo diario a las 07:00 y tumbó la API.
  //     El `LIMIT 3` con el que se validó dio verde porque la PRIMERA página sí entra por el
  //     índice; el coste aparece al avanzar. Validar paginación con la primera página no sirve.
  const current = new Map(); // retailer|sku → { id, cur_online, cur_list, cur_stock, cur_card }
  const PAGE = 25000;
  let cargados = 0;
  for (const idR of idsRetailer) {
    let ultSku = '';
    for (;;) {
      const rows = await query(
        `SELECT id, retailer, product_id, sku, cur_online, cur_list, cur_stock, cur_card, seller
         FROM products WHERE retailer = ? AND sku > ? ORDER BY sku LIMIT ${PAGE}`,
        [idR, ultSku]
      );
      for (const r of rows) current.set(BY_ID[r.retailer].name + '|' + r.sku, r);
      cargados += rows.length;
      if (rows.length < PAGE) break;
      ultSku = rows[rows.length - 1].sku;
    }
  }

  // 2. Diccionarios de marcas y categorías (nombre → id).
  const brands = new Map();
  const cats = new Map();
  const sellers = new Map(); // sellerId de la tienda → id interno
  for (const b of await query('SELECT id, name FROM brands')) brands.set(b.name, b.id);
  for (const c of await query('SELECT id, name FROM categories')) cats.set(c.name, c.id);
  for (const s of await query('SELECT id, name FROM sellers')) sellers.set(s.name, s.id);

  // Fichas propias por producto (hoy sólo Falabella, que es la que trae vendedor). Las de terceros no
  // entran: una talla suya nunca debe recibir el precio de la tienda. `product_id` se suelta después
  // de indexar porque son cientos de miles de textos que nadie más usa.
  const porProducto = new Map(); // retailer|product_id → [sku]
  const indexar = (retailer, pid, sku) => {
    const k = retailer + '|' + pid;
    const l = porProducto.get(k);
    if (l) l.push(sku); else porProducto.set(k, [sku]);
  };
  const propio = sellers.get(FALABELLA_PRIMERA_PARTE);
  for (const r of current.values()) {
    if (propio != null && r.seller === propio && r.product_id) indexar(BY_ID[r.retailer].name, r.product_id, r.sku);
    delete r.product_id;
  }

  let pendientes = [];
  const marcas = new Map(); // retailer|sku → sellerId de la tienda, para productos a re-etiquetar
  const runs = [];
  let escritos = 0;
  let guardados = 0;
  let porEscribir = 0; // filas que costarán los `pendientes`
  let topeAlcanzado = false;
  let descartados = 0;
  let ajenos = 0;
  let marcados = 0;

  // Igual firma que el writer local: síncrono, solo acumula, devuelve 1/0.
  function saveRow(row) {
    if (!permitidas.has(row.retailer)) {
      throw new Error(
        `saveRow recibió un producto de "${row.retailer}" pero esta corrida sólo cargó el estado de ` +
        `[${[...permitidas].join(', ')}]. Sin su estado previo lo trataría como nuevo y duplicaría ` +
        `su historial de precios.`
      );
    }
    const key = row.retailer + '|' + row.sku;
    const prev = current.get(key);

    // Vendedor (hoy sólo lo trae Falabella). Se anota cuando cambia o falta, aunque el producto
    // no se vaya a rastrear: sin esa marca no se puede distinguir "es de un tercero" de "está
    // descatalogado", y sin distinguirlo no se puede medir ni purgar el marketplace.
    if (row.seller_ext) {
      const idGuardado = prev?.seller ?? null;
      if (idGuardado == null || sellers.get(row.seller_ext) !== idGuardado) {
        marcas.set(key, { ext: row.seller_ext, label: row.seller_label ?? null, retailer: row.retailer });
      }
      // Sólo rastreamos lo que vende la propia tienda. Un seller del marketplace fija su precio
      // por su cuenta: no es "el precio de Falabella", y es de donde salen las anclas infladas.
      if (row.seller_ext !== FALABELLA_PRIMERA_PARTE) {
        ajenos++;
        return 0;
      }
    }
    const online = aCentimos(row.price_online);
    const list = aCentimos(row.price_list);
    const card = encodeCard(row.card_teaser);
    const stock = row.in_stock ? 1 : 0; // normalizado: si no, un boolean nunca casaría con el 0/1 de la base

    // Basura del marketplace: precios imposibles (un "Test Product" de un seller a S/999,999,999,999,
    // almohadas a S/19,000,000). Se descarta el punto entero; si el producto es nuevo, ni se crea.
    // Un producto ya rastreado conserva su último precio sano en vez de envenenar su mín/máx/promedio.
    if (!precioSano(online)) {
      descartados++;
      return 0;
    }

    if (prev && prev.cur_online === online && prev.cur_list === list &&
        prev.cur_stock === stock && prev.cur_card === card) {
      return 0;
    }
    // Lo ya escrito es la medida real de D1; lo pendiente se estima, y al volcarlo pasa a ser real.
    const filas = prev ? FILAS_CAMBIO : FILAS_ALTA;
    if (consumo.filasEscritas + porEscribir + marcas.size + filas > tope) {
      topeAlcanzado = true; // no se toca `current`: este cambio sigue pendiente para la próxima
      return 0;
    }
    guardados++;
    porEscribir += filas;
    if (!prev && row.seller_ext) indexar(row.retailer, row.product_id, row.sku);
    const ts = Math.floor(Date.now() / 1000);
    pendientes.push({ row, ts, esNuevo: !prev, online, list, card, stock });
    current.set(key, {
      id: prev?.id ?? null, seller: prev?.seller ?? null,
      cur_online: online, cur_list: list, cur_stock: stock, cur_card: card,
    });
    return 1;
  }

  // Otra ficha del mismo producto con exactamente el mismo precio (online, lista y tarjeta), o null.
  function hermanoIgual(row) {
    const online = aCentimos(row.price_online);
    const list = aCentimos(row.price_list);
    const card = encodeCard(row.card_teaser);
    return (porProducto.get(row.retailer + '|' + row.product_id) ?? []).find((sku) => {
      const c = current.get(row.retailer + '|' + sku);
      return sku !== row.sku && c?.cur_online === online && c.cur_list === list && c.cur_card === card;
    }) ?? null;
  }

  function insertRun(r) {
    runs.push(r);
  }

  // Da de alta los nombres que aún no estén en el diccionario y refresca el mapa con sus ids.
  async function asegurarDiccionario(tabla, mapa, nombres) {
    const nuevos = [...new Set(nombres.filter((n) => n != null && !mapa.has(n)))];
    if (!nuevos.length) return;
    await execChunks(nuevos.map((n) => `INSERT OR IGNORE INTO ${tabla} (name) VALUES (${q(n)})`));
    for (let i = 0; i < nuevos.length; i += 200) {
      const trozo = nuevos.slice(i, i + 200);
      const filas = await query(`SELECT id, name FROM ${tabla} WHERE name IN (${trozo.map(q).join(',')})`);
      for (const f of filas) mapa.set(f.name, f.id);
    }
  }

  // Da de alta vendedores nuevos y refresca el mapa con sus ids.
  async function asegurarSellers(vals) {
    const nuevos = [...new Map(
      vals.filter((v) => v.ext && !sellers.has(v.ext)).map((v) => [v.ext, v])
    ).values()];
    if (!nuevos.length) return;
    await execChunks(nuevos.map((v) =>
      `INSERT OR IGNORE INTO sellers (name, label) VALUES (${q(v.ext)},${q(v.label)})`));
    for (let i = 0; i < nuevos.length; i += 200) {
      const trozo = nuevos.slice(i, i + 200);
      const filas = await query(
        `SELECT id, name FROM sellers WHERE name IN (${trozo.map((v) => q(v.ext)).join(',')})`);
      for (const f of filas) sellers.set(f.name, f.id);
    }
  }

  // Etiqueta productos con su vendedor. La primera corrida tras introducir esto marca todo el
  // catálogo de Falabella (~128k); a partir de ahí sólo se escribe lo que cambia, así que el
  // coste se desvanece solo.
  async function escribirMarcas() {
    if (!marcas.size) return;
    const lote = [...marcas.entries()];
    marcas.clear();
    await asegurarSellers(lote.map(([, v]) => v));
    await execChunks(lote.map(([key, v]) => {
      const corte = key.indexOf('|');
      const r = RETAILERS[key.slice(0, corte)];
      return `UPDATE products SET seller=${num(sellers.get(v.ext) ?? null)} ` +
             `WHERE retailer=${r.id} AND sku=${q(key.slice(corte + 1))}`;
    }));
    for (const [key, v] of lote) {
      const prev = current.get(key);
      if (prev) prev.seller = sellers.get(v.ext) ?? null;
    }
    marcados += lote.length;
  }

  async function escribir(lote) {
    if (!lote.length) return;

    // Fase 1: marcas y categorías nuevas (los ids hacen falta para insertar productos).
    await asegurarDiccionario('brands', brands, lote.map((p) => p.row.brand));
    await asegurarDiccionario('categories', cats, lote.map((p) => p.row.category));

    // Fase 2: productos nuevos (id autogenerado por D1; ya nacen con su estado actual).
    const nuevos = lote.filter((p) => p.esNuevo);
    if (nuevos.length) {
      await execChunks(nuevos.map(({ row, ts, online, list, card, stock }) => {
        const r = RETAILERS[row.retailer];
        const slug = encodeUrl(r, row.product_id, row.url);
        const { img_var, img } = encodeImage(r, row.sku, row.image);
        return (
          `INSERT OR IGNORE INTO products ` +
          `(retailer,product_id,sku,name,brand,category,slug,img_var,img,first_seen,last_checked,cur_online,cur_list,cur_stock,cur_card,seller) ` +
          `VALUES (${r.id},${q(row.product_id)},${q(row.sku)},${q(row.name)},` +
          `${num(brands.get(row.brand) ?? null)},${num(cats.get(row.category) ?? null)},` +
          `${q(slug)},${img_var},${q(img)},${ts},${ts},` +
          `${num(online)},${num(list)},${stock},${num(card)},${num(sellers.get(row.seller_ext) ?? null)})`
        );
      }));
    }

    // Fase 3: price_points. El product_fk se resuelve en la propia base con INSERT..SELECT, así
    // no hay que pre-consultar los ids de los productos recién creados en la fase 2.
    // OR REPLACE protege contra un reintento dentro del mismo segundo (la PK es product_fk+ts).
    await execChunks(lote.map(({ row, ts, online, list, card, stock }) => {
      const r = RETAILERS[row.retailer];
      return (
        `INSERT OR REPLACE INTO price_points (product_fk,ts,price_online,price_list,card_price,in_stock) ` +
        `SELECT id,${ts},${num(online)},${num(list)},${num(card)},${stock} ` +
        `FROM products WHERE retailer=${r.id} AND sku=${q(row.sku)}`
      );
    }));

    // Fase 4: estado actual de los productos que ya existían.
    await execChunks(lote.filter((p) => !p.esNuevo).map(({ row, ts, online, list, card, stock }) => {
      const r = RETAILERS[row.retailer];
      return (
        `UPDATE products SET cur_online=${num(online)},cur_list=${num(list)},` +
        `cur_stock=${stock},cur_card=${num(card)},last_checked=${ts} ` +
        `WHERE retailer=${r.id} AND sku=${q(row.sku)}`
      );
    }));

    escritos += lote.length;
    console.log(`${new Date().toISOString()} [d1] lote de ${lote.length} escrito (${escritos} en total)`);
  }

  // Vuelca solo si ya se acumuló bastante. El colector la llama al cerrar cada categoría.
  async function maybeFlush() {
    await escribirMarcas();
    if (pendientes.length < UMBRAL) return;
    const lote = pendientes;
    pendientes = [];
    await escribir(lote);
    porEscribir = 0;
  }

  // Vuelca todo lo que quede, más la bitácora de corridas.
  async function flush() {
    await escribirMarcas();
    while (pendientes.length) {
      await escribir(pendientes.splice(0, UMBRAL));
    }
    porEscribir = 0;
    if (runs.length) {
      // El gasto se mide por proceso: si tocó varias tiendas va entero en la última, así la suma del
      // día (que es lo que lee correr.js) cuadra. El +1 por corrida es la propia fila de `runs`.
      const gasto = consumo.filasEscritas + runs.length;
      await execChunks(runs.map((r, i) =>
        `INSERT INTO runs (ts,retailer,categories,products,changes,errors,duration_ms,status,filas) ` +
        `VALUES (${Math.floor(Date.parse(r.ts) / 1000)},${q(r.retailer)},${num(r.categories)},` +
        `${num(r.products)},${num(r.changes)},${num(r.errors)},${num(r.duration_ms)},${q(r.status)},${i === runs.length - 1 ? gasto : 0})`
      ));
      runs.length = 0;
    }
    console.log(`${new Date().toISOString()} [d1] ${guardados} cambios, ${consumo.filasEscritas} filas escritas en D1`);
    if (ajenos || marcados) {
      console.log(`${new Date().toISOString()} [d1] ${ajenos} items de terceros ignorados (marketplace), ${marcados} productos etiquetados con su vendedor`);
    }
    if (descartados) {
      console.log(`${new Date().toISOString()} [d1] ${descartados} puntos descartados por precio imposible (>S/${(PRECIO_MAX_CENTIMOS / 100).toLocaleString('es-PE')})`);
    }
  }

  return {
    saveRow, insertRun, maybeFlush, flush, loaded: cargados,
    topeAlcanzado: () => topeAlcanzado,
    conocido: (retailer, sku) => current.has(retailer + '|' + sku),
    hermanoIgual,
    guardados: () => guardados,
    filasEscritas: () => consumo.filasEscritas,
  };
}

async function execChunks(statements, perChunk = 25) {
  for (let i = 0; i < statements.length; i += perChunk) {
    const chunk = statements.slice(i, i + perChunk);
    if (chunk.length) await exec(chunk.join(';\n') + ';');
  }
}
