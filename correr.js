// Reparto de la corrida programada: las 4 tiendas, una tras otra, con un tope COMÚN de cambios.
//
// Por qué existe (2026-12-27): el plan Free de D1 permite 100,000 filas escritas al día y, al
// pasarse, deja de responder hasta las 00:00 UTC, API pública incluida. Medido ese día: un
// producto nuevo escribe 4 filas (la suya, dos índices y su precio) y un cambio de precio, 2. El tope
// es 11,000 porque aun si todo fueran altas, dos corridas darían 88,000 filas. En régimen normal una
// corrida guarda unos 4,000 cambios, así que sólo actúa tras una parada larga.
//
// La tienda que abre ROTA con el número de corrida: si el tope se agota siempre en la primera, sin
// rotar las demás no se recolectarían nunca. Una tienda que falla no arrastra a las siguientes; el
// proceso sale con error al final para que GitHub avise.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from './d1-client.js';

export const TIENDAS = ['oechsle', 'plazavea', 'promart', 'falabella'];

export function orden(numeroDeCorrida) {
  const k = ((numeroDeCorrida % TIENDAS.length) + TIENDAS.length) % TIENDAS.length;
  return [...TIENDAS.slice(k), ...TIENDAS.slice(0, k)];
}

// Máximo de registros por DÍA UTC, que es como Cloudflare cuenta el cupo: 23,000 × 4 filas = 92,000 de
// 100,000. El tope por corrida ya cubre las dos programadas; esto cubre además las manuales y los días
// en que una atrasada cae junto a las otras dos.
export const TOPE_DIARIO = 23000;
export const topeDeHoy = (tope, guardadosHoy) => Math.max(0, Math.min(tope, TOPE_DIARIO - guardadosHoy));

export function correr({ tope, numero, lanzar, solo = null, log = console.log }) {
  let resto = tope;
  const fallidas = [];
  for (const tienda of solo ? [solo] : orden(numero)) {
    if (resto <= 0) {
      log(`== ${tienda}: queda para la próxima corrida (cupo de cambios agotado) ==`);
      continue;
    }
    log(`== ${tienda}: hasta ${resto} cambios ==`);
    const { codigo, gastado } = lanzar(tienda, resto);
    if (codigo !== 0) fallidas.push(tienda);
    // Si el proceso murió antes de anotar su gasto no se sabe cuánto escribió: se da por gastado
    // todo. Perder una corrida cuesta menos que tumbar la API.
    resto -= gastado ?? resto;
  }
  return { fallidas, usados: tope - resto };
}

function lanzarProceso(tienda, resto) {
  const cupo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cupo-')), 'n');
  const args = tienda === 'falabella'
    ? ['falabella/collect-falabella.js', '--tope', String(resto)]
    : ['collect.js', '--retailer', tienda, '--tope', String(resto)];
  const r = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    cwd: path.dirname(fileURLToPath(import.meta.url)),
    env: { ...process.env, CUPO_FILE: cupo },
  });
  const gastado = fs.existsSync(cupo) ? Number(fs.readFileSync(cupo, 'utf8')) : null;
  return { codigo: r.status ?? 1, gastado };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tope = Number(process.env.TOPE_CAMBIOS || 11000);
  const numero = Number(process.env.GITHUB_RUN_NUMBER || 0);
  if (!Number.isInteger(tope) || tope <= 0) throw new Error(`TOPE_CAMBIOS inválido: ${process.env.TOPE_CAMBIOS}`);
  const solo = process.env.TIENDA || null;
  if (solo && !TIENDAS.includes(solo)) throw new Error(`TIENDA desconocida: ${solo}`);
  const [{ n }] = await query(`SELECT COALESCE(SUM(changes), 0) n FROM runs WHERE ts >= ${Math.floor(Date.now() / 86400000) * 86400}`);
  const hoy = topeDeHoy(tope, n);
  console.log(`== Hoy (UTC) van ${n} registros guardados; esta corrida puede guardar ${hoy} ==`);
  const { fallidas, usados } = correr({ tope: hoy, numero, lanzar: lanzarProceso, solo });
  console.log(`== FIN: ${usados} de ${hoy} cambios del cupo${fallidas.length ? ` · fallaron: ${fallidas.join(', ')}` : ''} ==`);
  process.exit(fallidas.length ? 1 : 0);
}
