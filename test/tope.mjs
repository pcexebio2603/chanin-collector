// El tope de cambios: que corte, que no pierda nada y que ninguna tienda quede siempre al final.
// D1 se simula en memoria interceptando fetch; el writer es el real.
import assert from 'node:assert/strict';
process.env.CLOUDFLARE_API_TOKEN = 'prueba';
const { correr, orden, TIENDAS } = await import('../correr.js');

const base = new Map(); // sku → cur_online
let sentencias = [];
globalThis.fetch = async (_u, { body }) => {
  const { sql, params } = JSON.parse(body);
  let results = [];
  if (/FROM products WHERE retailer = \?/.test(sql)) {
    results = [...base].filter(([s]) => s > params[1]).sort().map(([sku, cur], i) => ({
      id: i + 1, retailer: params[0], sku, cur_online: cur, cur_list: null, cur_stock: 1, cur_card: null, seller: null }));
  }
  for (const m of sql.matchAll(/UPDATE products SET cur_online=(\d+).*?sku='(\w+)'/g)) base.set(m[2], Number(m[1]));
  if (/INSERT/.test(sql)) sentencias.push(sql);
  // Lo que cobra D1 por sentencia, con los índices de la base real.
  const n = (re) => (sql.match(re) ?? []).length;
  const rows_written = 3 * n(/INTO products/g) + n(/INTO price_points/g) + n(/UPDATE products/g) + n(/INTO runs/g);
  return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results, meta: { rows_written } }] }) };
};
const { makeD1Writer } = await import('../d1-writer.js');
const { consumo } = await import('../d1-client.js');
const log = console.log; console.log = () => {};
for (let i = 0; i < 25; i++) base.set('s' + String(i).padStart(2, '0'), 1000);
const filas = [...base.keys()].map((sku) => ({ retailer: 'oechsle', sku, price_online: 20, price_list: null, card_teaser: null, in_stock: 1 }));

const porCorrida = [];
for (let c = 0; c < 4; c++) {
  consumo.filasEscritas = 0; // cada corrida es un proceso nuevo
  const w = await makeD1Writer(['oechsle'], { tope: 20 });
  let n = 0;
  for (const f of filas) { n += w.saveRow(f); if (w.topeAlcanzado()) break; }
  await w.flush();
  porCorrida.push([n, w.topeAlcanzado(), w.filasEscritas()]);
}
console.log = log;
assert.deepEqual(porCorrida, [[10, true, 20], [10, true, 20], [5, false, 10], [0, false, 0]]);
assert.ok([...base.values()].every((v) => v === 2000));
log('OK   el tope corta en 20 filas (10 cambios de precio) y las corridas siguientes completan los 25 sin repetir');

const w = await makeD1Writer(['oechsle']);
let sin = 0; for (const f of filas) sin += w.saveRow({ ...f, price_online: 30 });
assert.equal(sin, 25); assert.equal(w.topeAlcanzado(), false);
log('OK   sin tope guarda todo, como antes');

{
  // Lo que había en la base el 2026-12-28, con la prueba acotada de Plaza Vea y el 'ok' falso de Falabella.
  const d = (t) => Date.parse(t + 'Z') / 1000;
  const reales = [
    ['oechsle', '2026-11-08T06:28:56', 94786, 'ok'], ['plazavea', '2026-11-08T07:08:48', 92834, 'ok'],
    ['promart', '2026-11-08T07:36:21', 100482, 'ok'], ['falabella', '2026-11-08T08:57:09', 139456, 'parcial'],
    ['plazavea', '2026-12-27T18:50:09', 24574, 'ok'], ['oechsle', '2026-12-27T18:51:32', 350, 'tope'],
    ['promart', '2026-12-28T06:40:31', 37129, 'tope'], ['falabella', '2026-12-28T21:17:19', 4798, 'ok'],
    ['oechsle', '2026-12-28T21:28:32', 12857, 'tope'],
  ].map(([retailer, ts, products, status]) => ({ retailer, ts: d(ts), products, status }));
  assert.deepEqual(orden(reales), ['oechsle', 'falabella', 'promart', 'plazavea']);
  const mas = (retailer, ts, products, status) => reales.push({ retailer, ts: d(ts), products, status });
  mas('oechsle', '2026-12-29T00:40:00', 60000, 'tope');
  assert.equal(orden(reales)[0], 'oechsle');
  mas('oechsle', '2026-12-29T12:40:00', 95000, 'ok');
  assert.deepEqual(orden(reales), ['falabella', 'oechsle', 'promart', 'plazavea']);
  mas('falabella', '2026-12-29T13:00:00', 25000, 'parcial');
  assert.deepEqual(orden(reales), ['oechsle', 'falabella', 'promart', 'plazavea']);
  assert.deepEqual([...orden([])].sort(), [...TIENDAS].sort());
}
log('OK   primero las tiendas por departamento, Plaza Vea al final; a igual prioridad, la más atrasada');

const visto = [];
let r = correr({ tope: 10000, log() {}, lanzar: (t, resto) => { visto.push([t, resto]); return { codigo: 0, gastado: t === 'falabella' ? 3000 : 6500 }; } });
assert.deepEqual(visto, [['falabella', 10000], ['oechsle', 7000]]); assert.equal(r.usados, 9500);
log('OK   el cupo se comparte y con menos del mínimo no se lanza otra tienda');

r = correr({ tope: 10000, log() {}, lanzar: (t) => ({ codigo: t === 'oechsle' ? 1 : 0, gastado: 5 }) });
assert.deepEqual(r.fallidas, ['oechsle']); assert.equal(r.usados, 20);
r = correr({ tope: 10000, log() {}, lanzar: () => ({ codigo: 1, gastado: null }) });
assert.equal(r.usados, 10000);
log('OK   una tienda caída no arrastra a las demás; un gasto desconocido cuenta como todo');

{
  const { correr: c, topeDeHoy } = await import('../correr.js');
  assert.deepEqual([topeDeHoy(44000, 0), topeDeHoy(44000, 44000), topeDeHoy(44000, 55781), topeDeHoy(44000, 95000)], [44000, 44000, 34219, 0]);
  const vistas = [];
  c({ tope: 5000, solo: 'falabella', log: () => {}, lanzar: (t) => { vistas.push(t); return { codigo: 0, gastado: 1 }; } });
  c({ tope: 0, log: () => {}, lanzar: (t) => { vistas.push(t); return { codigo: 0, gastado: 1 }; } });
  assert.deepEqual(vistas, ['falabella']);
  console.log('OK   una tercera corrida del día sólo usa lo que queda del cupo, y se puede pedir una sola tienda');
}

{
  // Altas y cambios mezclados, en varios volcados: nunca se pasa, y `runs.filas` dice lo que cobró D1.
  sentencias = []; consumo.filasEscritas = 0; const l = console.log; console.log = () => {};
  const w = await makeD1Writer(['oechsle'], { tope: 31000 });
  let altas = 0, cambios = 0;
  for (let i = 0; i < 9000 && !w.topeAlcanzado(); i++) {
    if (i < 25) cambios += w.saveRow({ ...filas[i], price_online: 77 });
    altas += w.saveRow({ retailer: 'oechsle', product_id: 'p' + i, sku: 'n' + i, name: 'x', url: 'https://www.oechsle.pe/x', image: null, price_online: 50, price_list: null, card_teaser: null, in_stock: 1 });
    if (i % 3000 === 2999) await w.maybeFlush();
  }
  w.insertRun({ ts: '2026-12-28T00:00:00Z', retailer: 'oechsle', categories: 1, products: 1, changes: 1, errors: 0, duration_ms: 1, status: 'tope' });
  await w.flush(); console.log = l;
  assert.equal(cambios, 25); assert.equal(altas, Math.floor((31000 - 50) / 4));
  const cobrado = consumo.filasEscritas; // incluye la fila de `runs`
  assert.equal(cobrado, altas * 4 + 50 + 1); assert.ok(cobrado - 1 <= 31000);
  assert.match(sentencias.find((s) => /INTO runs/.test(s)), new RegExp(`'tope',${cobrado}\\)`));
  console.log('OK   con altas y cambios mezclados no se pasa del tope y runs.filas guarda lo que cobró D1');
}
