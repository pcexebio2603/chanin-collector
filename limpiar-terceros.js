// Borra de la base los productos de Falabella que vende OTRO: no se siguen desde el 2026-07-27 y la API
// ya no los sirve. Antes de borrar cada tanda guarda sus filas en un archivo, para poder deshacer.
//
//   node limpiar-terceros.js --max 100 --respaldo ruta.jsonl               sólo cuenta (no borra)
//   node limpiar-terceros.js --max 100 --respaldo ruta.jsonl --borrar
//   … --desde <sku>   continúa donde quedó la tanda anterior (lo imprime al terminar)
//
// CUÁNDO: sólo con Falabella recién recorrida entera. El vendedor se corrige al volver a ver el
// producto; con la recolección atrasada se borraría algo que hoy sí vende Falabella.
// COSTO (medido el 2026-12-28 con 100 productos): 1 fila por producto y 1 por precio, 2.4 por producto en
// total. Sale del mismo cupo diario que usa el colector (ver correr.js), que NO sabe de este gasto.
import fs from 'node:fs';
import { query, exec, consumo } from './d1-client.js';
import { RETAILERS, FALABELLA_PRIMERA_PARTE } from './schema-v2.js';

const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
const max = Number(arg('--max'));
const respaldo = arg('--respaldo');
const borrar = process.argv.includes('--borrar');
if (!Number.isInteger(max) || max <= 0 || !respaldo) throw new Error('uso: --max <productos> --respaldo <archivo> [--desde <sku>] [--borrar]');

const [propio] = await query('SELECT id FROM sellers WHERE name = ?', [FALABELLA_PRIMERA_PARTE]);
if (!propio) throw new Error(`no existe el vendedor ${FALABELLA_PRIMERA_PARTE}: sin él no se distingue lo propio`);

let desde = arg('--desde') ?? '';
let productos = 0, precios = 0, leidos = 0;
while (productos < max) {
  const filas = await query('SELECT * FROM products WHERE retailer = ? AND sku > ? ORDER BY sku LIMIT 1000', [RETAILERS.falabella.id, desde]);
  if (!filas.length) { desde = null; break; }
  leidos += filas.length;
  const ajenos = filas.filter((f) => f.seller != null && f.seller !== propio.id).slice(0, max - productos);
  for (let i = 0; i < ajenos.length; i += 100) {
    const lote = ajenos.slice(i, i + 100);
    const ids = lote.map((f) => f.id).join(',');
    const pp = await query(`SELECT * FROM price_points WHERE product_fk IN (${ids})`);
    fs.appendFileSync(respaldo, lote.map((f) => JSON.stringify({ products: f }) + '\n').join('') + pp.map((f) => JSON.stringify({ price_points: f }) + '\n').join(''));
    if (borrar) {
      // En una sola llamada y con el vendedor otra vez en la condición, por si cambió entre medio.
      const sigue = `SELECT id FROM products WHERE id IN (${ids}) AND seller IS NOT NULL AND seller <> ${propio.id}`;
      await exec(`DELETE FROM price_points WHERE product_fk IN (${sigue});\nDELETE FROM products WHERE id IN (${ids}) AND seller IS NOT NULL AND seller <> ${propio.id};`);
    }
    productos += lote.length; precios += pp.length;
  }
  desde = productos >= max ? (ajenos.at(-1)?.sku ?? filas.at(-1).sku) : filas.at(-1).sku;
}
console.log(`${borrar ? 'Borrados' : 'Se borrarían'} ${productos} productos y ${precios} precios; ${consumo.filasEscritas} filas escritas, ${leidos} productos leídos`);
console.log(desde == null ? 'No queda ninguno.' : `Para seguir: --desde ${desde}`);
