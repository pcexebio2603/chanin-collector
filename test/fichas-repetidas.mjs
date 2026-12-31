// El mismo producto llega cada día con otra talla y sin la lista de tallas: no debe abrir otra ficha.
// Writer real; D1 simulada en memoria interceptando fetch.
import assert from 'node:assert/strict';
process.env.CLOUDFLARE_API_TOKEN = 'prueba';
const VENDEDORES = [{ id: 3, name: 'FALABELLA_PERU' }, { id: 9, name: 'OTRO' }];
let base = [];
globalThis.fetch = async (_u, { body }) => {
  const { sql, params } = JSON.parse(body);
  let results = [];
  if (/FROM products WHERE retailer = \?/.test(sql)) results = base.filter((p) => p.sku > params[1]).map((p) => ({ ...p, retailer: params[0] }));
  if (/FROM sellers/.test(sql)) results = VENDEDORES;
  for (const m of sql.matchAll(/INTO products .*?VALUES \(\d+,'(\w+)','(\w+)'.*?,\d+,\d+,(\d+),(\w+),1,(\w+),(\w+)\)/g))
    base.push(ficha(m[1], m[2], Number(m[3]), m[4] === 'NULL' ? null : Number(m[4]), m[6] === 'NULL' ? null : Number(m[6])));
  for (const m of sql.matchAll(/UPDATE products SET cur_online=(\d+).*?sku='(\w+)'/g)) base.find((p) => p.sku === m[2]).cur_online = Number(m[1]);
  return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results, meta: { rows_written: 1 } }] }) };
};
const ficha = (product_id, sku, cur_online, cur_list = 25990, seller = 3) =>
  ({ id: base.length + 1, product_id, sku, cur_online, cur_list, cur_stock: 1, cur_card: null, seller });
const { makeD1Writer } = await import('../d1-writer.js');
const { skusAGuardar } = await import('../falabella/variantes.js');
const log = console.log;

// Una corrida: qué SKU representa hoy a cada producto y a qué precio.
async function corrida(items) {
  console.log = () => {};
  const w = await makeD1Writer(['falabella']);
  let cambios = 0;
  for (const [pid, sku, precio, extra = {}] of items) {
    const row = { retailer: 'falabella', product_id: pid, sku, name: 'x', brand: 'b', category: 'c', url: '', image: '',
      price_online: precio, price_list: 259.9, card_teaser: null, in_stock: 1, seller_ext: 'FALABELLA_PERU', ...extra };
    for (const s of skusAGuardar({ productId: pid, skuId: sku, variants: [] }, (x) => w.conocido('falabella', x), () => w.hermanoIgual(row)))
      cambios += w.saveRow({ ...row, sku: s });
  }
  await w.flush();
  console.log = log;
  return cambios;
}
const skus = () => base.map((p) => p.sku).sort().join();

assert.equal(await corrida([['P', 'A', 155.94]]), 1);
for (const t of ['B', 'C', 'D']) assert.equal(await corrida([['P', t, 155.94]]), 0);
assert.equal(skus(), 'A');
log('OK   la talla rota cada día y el producto conserva una sola ficha');

assert.equal(await corrida([['P', 'A', 120]]), 1); assert.equal(skus(), 'A'); assert.equal(base[0].cur_online, 12000);
assert.equal(await corrida([['P', 'B', 120]]), 0); assert.equal(skus(), 'A');
log('OK   una rebaja en la talla que seguimos se guarda en su ficha');

assert.equal(await corrida([['P', 'B', 99]]), 1); assert.equal(skus(), 'A,B'); assert.equal(base[0].cur_online, 12000);
log('OK   otra talla a otro precio no toca la ficha existente: abre la suya');

base = []; assert.equal(await corrida([['P', 'A', 50], ['P', 'B', 50], ['Q', 'C', 50]]), 2); assert.equal(skus(), 'A,C');
log('OK   también dentro de una misma corrida, y nunca entre productos distintos');

base = [ficha('P', 'A', 5000, 25990, 9), ficha('R', 'E', 5000, 25990, null)];
assert.equal(await corrida([['P', 'B', 50]]), 1); assert.equal(skus(), 'A,B,E');
log('OK   la ficha de otro vendedor no cuenta como hermana');

base = [ficha('P', 'A', 5000)];
assert.equal(await corrida([['P', 'B', 50, { price_list: 300 }]]), 1);
assert.equal(await corrida([['P', 'C', 50, { card_teaser: '{"type":"cmrPrice","price":40,"label":"CMR"}' }]]), 1);
assert.equal(skus(), 'A,B,C');
log('OK   el precio normal y el de tarjeta también tienen que coincidir');
