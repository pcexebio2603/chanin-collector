// El colector de Falabella ante un 429 y ante páginas sin productos, contra un sitio y una base simulados (no sale a la red).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.LIMITE_MODO) {
  let n = 0;
  const vistas = {};
  let paginas1 = 0;
  globalThis.fetch = async (u) => {
    u = String(u);
    if (u.includes('api.cloudflare.com')) return new Response(JSON.stringify({ success: true, result: [{ results: [], meta: {} }] }));
    if (!u.includes('/listing/')) return new Response('<html>');
    const q = new URL(u).searchParams;
    if (q.get('f.derived.variant.sellerId') !== 'FALABELLA' || !q.get('sortBy')) return new Response('', { status: 400 });
    n++;
    const modo = process.env.LIMITE_MODO;
    if (modo.startsWith('vacias')) {
      // Cada categoría declara 5 páginas de 2 y tiene 5, salvo Monitores (4) y Laptops (6), como en el sitio.
      // La 3 (y la 1 de Tablets) llegan sin productos las primeras veces; una de Impresoras, con error.
      const [cat, page] = [q.get('categoryId'), Number(q.get('page'))];
      const vez = (vistas[cat + page] = (vistas[cat + page] ?? 0) + 1);
      if (cat === 'cat13830464') return new Response(JSON.stringify({ responseType: 'alt', data: { altUrl: 'https://www.falabella.com.pe/falabella-pe/product/1/consola/1' } }));
      if (page > ({ cat40695: 4, cat40712: 6 }[cat] ?? 5) || (cat === 'cat3180533' && page === 2 && vez === 1))
        return new Response(JSON.stringify({ responseType: 'Page not found', data: { results: [] } }), { status: 409 });
      const nunca = modo === 'vacias siempre' && cat === 'cat40712' && page === 3;
      if (nunca || (vez <= 2 && (page === 3 || (page === 1 && cat === 'cat270476'))))
        return new Response(JSON.stringify({ responseType: 'alt', data: { altUrl: '/falabella-pe' } }));
      return new Response(JSON.stringify({ data: { pagination: { count: 10, perPage: 2 }, results: [0, 1].map((k) => (
        { productId: `${cat}-${page}-${k}`, skuId: `${cat}-${page}-${k}`, sellerId: 'FALABELLA_PERU', prices: [{ type: 'internetPrice', price: ['10'] }] })) } }));
    }
    const limitado = process.env.LIMITE_MODO === 'siempre' ? q.get('page') === '1' && ++paginas1 > 3 : n === 2 || n === 3;
    if (limitado) return new Response('', { status: 429, headers: { 'retry-after': '0.01' } });
    if (q.get('page') !== '1') return new Response('{}', { status: 409 });
    return new Response(JSON.stringify({ data: { pagination: { count: 1, perPage: 48 }, results: [
      { productId: 'p' + n, skuId: 's' + n, sellerId: 'FALABELLA_PERU', prices: [{ type: 'internetPrice', price: ['10'] }] }] } }));
  };
  const st = globalThis.setTimeout; // las pausas del colector, sin esperarlas
  globalThis.setTimeout = (f, ms, ...a) => st(f, Math.min(ms, 1), ...a);
} else {
  const correr = (modo) => spawnSync(process.execPath, ['--import', fileURLToPath(import.meta.url), 'falabella/collect-falabella.js'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30000, env: { ...process.env, LIMITE_MODO: modo, CLOUDFLARE_API_TOKEN: 'x' } }).stdout;
  let s = correr('un rato');
  assert.equal(s.match(/HTTP 429: espero/g).length, 2);
  assert.match(s, /FIN ok: 39 SKUs/);
  console.log('OK   un 429 pasajero se espera y no se pierde ninguna categoría');
  s = correr('siempre');
  assert.match(s, /FIN parcial: 3 SKUs vistos, 3 cambios guardados, 1 errores/);
  assert.match(s, /se corta aquí/);
  console.log('OK   si el límite persiste deja de insistir y guarda lo que alcanzó');
  s = correr('vacias');
  assert.match(s, /Tablets \(cat270476\): 5 páginas/);
  assert.match(s, /Monitores \(cat40695\): 4 páginas/); // declara 5: no es un error
  assert.match(s, /Laptops \(cat40712\): 6 páginas/); // declara 5: la sexta también se lee
  assert.match(s, /Impresoras \(cat3180533\): 5 páginas/); // "no existe" en la 2 de 5: se vuelve a pedir
  assert.match(s, /Consolas PlayStation \(cat13830464\): un solo producto/);
  assert.match(s, /FIN ok: 380 SKUs vistos, 380 cambios guardados, 0 errores/); // 38 categorías × 10
  console.log('OK   una página que llega sin productos o con error se vuelve a pedir y no corta la categoría; el final es el que dice el sitio, no el total');
  s = correr('vacias siempre');
  assert.match(s, /Laptops \(cat40712\): 5 páginas/);
  assert.match(s, /ERROR en categoría Laptops .*1 páginas nunca llegaron con productos \(3\)/);
  assert.match(s, /FIN parcial: 378 SKUs vistos, 378 cambios guardados, 1 errores/);
  console.log('OK   si nunca llega, se guarda el resto y la corrida dice "parcial", no "ok"');
}
