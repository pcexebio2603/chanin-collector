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
  return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results, meta: { rows_written: 3 } }] }) };
};
const { makeD1Writer } = await import('../d1-writer.js');
const log = console.log; console.log = () => {};
for (let i = 0; i < 25; i++) base.set('s' + String(i).padStart(2, '0'), 1000);
const filas = [...base.keys()].map((sku) => ({ retailer: 'oechsle', sku, price_online: 20, price_list: null, card_teaser: null, in_stock: 1 }));

const porCorrida = [];
for (let c = 0; c < 4; c++) {
  const w = await makeD1Writer(['oechsle'], { tope: 10 });
  let n = 0;
  for (const f of filas) { n += w.saveRow(f); if (w.topeAlcanzado()) break; }
  await w.flush();
  porCorrida.push([n, w.topeAlcanzado(), w.guardados()]);
}
console.log = log;
assert.deepEqual(porCorrida, [[10, true, 10], [10, true, 10], [5, false, 5], [0, false, 0]]);
assert.ok([...base.values()].every((v) => v === 2000));
log('OK   el tope corta en 10 y las corridas siguientes completan los 25 sin repetir');

const w = await makeD1Writer(['oechsle']);
let sin = 0; for (const f of filas) sin += w.saveRow({ ...f, price_online: 30 });
assert.equal(sin, 25); assert.equal(w.topeAlcanzado(), false);
log('OK   sin tope guarda todo, como antes');

assert.deepEqual(new Set([0, 1, 2, 3].map((n) => orden(n)[0])), new Set(TIENDAS));
assert.ok([5, 770, 773].every((n) => new Set(orden(n)).size === 4));
log('OK   en 4 corridas seguidas abre cada tienda una vez');

const visto = [];
let r = correr({ tope: 100, numero: 0, log() {}, lanzar: (t, resto) => { visto.push([t, resto]); return { codigo: 0, gastado: t === 'oechsle' ? 30 : 70 }; } });
assert.deepEqual(visto, [['oechsle', 100], ['plazavea', 70]]); assert.equal(r.usados, 100);
log('OK   el cupo se comparte y al agotarse no se lanza otra tienda');

r = correr({ tope: 100, numero: 0, log() {}, lanzar: (t) => ({ codigo: t === 'oechsle' ? 1 : 0, gastado: 5 }) });
assert.deepEqual(r.fallidas, ['oechsle']); assert.equal(r.usados, 20);
r = correr({ tope: 100, numero: 0, log() {}, lanzar: () => ({ codigo: 1, gastado: null }) });
assert.equal(r.usados, 100);
log('OK   una tienda caída no arrastra a las demás; un gasto desconocido cuenta como todo');

{
  const { correr: c, topeDeHoy } = await import('../correr.js');
  assert.deepEqual([topeDeHoy(11000, 0), topeDeHoy(11000, 11000), topeDeHoy(11000, 22000), topeDeHoy(11000, 24000)], [11000, 11000, 1000, 0]);
  const vistas = [];
  c({ tope: 5, numero: 2, solo: 'falabella', log: () => {}, lanzar: (t) => { vistas.push(t); return { codigo: 0, gastado: 1 }; } });
  c({ tope: 0, numero: 2, log: () => {}, lanzar: (t) => { vistas.push(t); return { codigo: 0, gastado: 1 }; } });
  assert.deepEqual(vistas, ['falabella']);
  console.log('OK   una tercera corrida del día sólo usa lo que queda del cupo, y se puede pedir una sola tienda');
}
