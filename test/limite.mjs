// El colector de Falabella ante un 429, contra un sitio y una base simulados (no sale a la red).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.LIMITE_MODO) {
  let n = 0;
  globalThis.fetch = async (u) => {
    u = String(u);
    if (u.includes('api.cloudflare.com')) return new Response(JSON.stringify({ success: true, result: [{ results: [], meta: {} }] }));
    if (!u.includes('/listing/')) return new Response('<html>');
    const q = new URL(u).searchParams;
    if (q.get('f.derived.variant.sellerId') !== 'FALABELLA' || !q.get('sortBy')) return new Response('', { status: 400 });
    n++;
    const limitado = process.env.LIMITE_MODO === 'siempre' ? n > 3 : n === 2 || n === 3;
    if (limitado) return new Response('', { status: 429, headers: { 'retry-after': '0.01' } });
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
}
