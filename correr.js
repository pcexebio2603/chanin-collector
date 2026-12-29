// Reparto de la corrida programada: las 4 tiendas, una tras otra, con un tope COMÚN de filas escritas.
//
// Por qué existe (2026-12-27): el plan Free de D1 permite 100,000 filas escritas al día y, al
// pasarse, deja de responder hasta las 00:00 UTC, API pública incluida. Un producto nuevo escribe 4
// filas y un cambio de precio, 2. Hasta el 2026-12-28 el tope se contaba en cambios suponiendo 4 por
// cada uno; medido ese día eran 2.3 (Falabella) y 2.7 (Promart), y se desperdiciaba casi la mitad.
//
// Primero van las tiendas por departamento, luego Promart y al final Plaza Vea (decisión de Pablo,
// 2026-12-29). Sólo pesa mientras falte cupo: al día, las cuatro caben en cada corrida.
// A igual prioridad abre la que lleva MÁS TIEMPO SIN COMPLETARSE, y sigue abriendo hasta que se completa:
// cada corrida avanza sobre lo que guardó la anterior. Hasta el 2026-12-28 rotaba con el número de corrida,
// pero el respaldo de GitHub también gasta números: con el reloj habría avanzado de dos en dos y dos
// tiendas no habrían abierto nunca.
// Una tienda que falla no arrastra a las siguientes; el proceso sale con error al final para que GitHub avise.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from './d1-client.js';
import { RETAILERS } from './schema-v2.js';

const PRIORIDAD = { falabella: 1, oechsle: 1, promart: 2, plazavea: 3 };
export const TIENDAS = Object.keys(PRIORIDAD);

// `runs`: [{ retailer, ts (s), products, status }]. Completa = la misma vara que usa la API para cerrar
// un hueco (storeGaps, en api/aggregates.js): 'ok' o 'parcial' y con lo que la tienda suele tener.
const FRACCION_COMPLETA = 0.5;
export function orden(runs) {
  const ultima = (tienda) => {
    const alcance = RETAILERS[tienda]?.alcance;
    const suyas = runs.filter((r) => r.retailer === tienda);
    const completas = (rs, piso) => {
      const max = Math.max(piso, ...rs.map((r) => r.products));
      return rs.filter((r) => (r.status === 'ok' || r.status === 'parcial') && r.products >= max * FRACCION_COMPLETA);
    };
    const corte = alcance?.desde ?? Infinity;
    return Math.max(0, ...[
      ...completas(suyas.filter((r) => r.ts < corte), 0),
      ...completas(suyas.filter((r) => r.ts >= corte), alcance?.esperado ?? 0),
    ].map((r) => r.ts));
  };
  const cuando = new Map(TIENDAS.map((t) => [t, ultima(t)]));
  return [...TIENDAS].sort((a, b) => PRIORIDAD[a] - PRIORIDAD[b] || cuando.get(a) - cuando.get(b));
}

// Por corrida: dos programadas al tope dan 88,000, aunque una muera sin anotar lo que gastó.
export const TOPE_CORRIDA = 44000;
// Por DÍA UTC, que es como cuenta Cloudflare: cubre además las manuales y las atrasadas. Los 10,000
// restantes son margen para el reverificador, el chequeo semanal y la bitácora.
export const TOPE_DIARIO = 90000;
// Con menos que esto no se abre otra tienda: cargar su estado lee hasta 617,000 filas para no guardar casi nada.
export const MINIMO = 2000;
export const topeDeHoy = (tope, escritasHoy) => Math.max(0, Math.min(tope, TOPE_DIARIO - escritasHoy));

export function correr({ tope, runs = [], lanzar, solo = null, log = console.log }) {
  let resto = tope;
  const fallidas = [];
  for (const tienda of solo ? [solo] : orden(runs)) {
    if (resto < MINIMO) {
      log(`== ${tienda}: queda para la próxima corrida (cupo de escritura agotado) ==`);
      continue;
    }
    log(`== ${tienda}: hasta ${resto} filas ==`);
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
  const tope = Number(process.env.TOPE_FILAS || TOPE_CORRIDA);
  if (!Number.isInteger(tope) || tope <= 0) throw new Error(`TOPE_FILAS inválido: ${process.env.TOPE_FILAS}`);
  const solo = process.env.TIENDA || null;
  if (solo && !TIENDAS.includes(solo)) throw new Error(`TIENDA desconocida: ${solo}`);
  const [{ n }] = await query(`SELECT COALESCE(SUM(COALESCE(filas, changes * 4)), 0) n FROM runs WHERE ts >= ${Math.floor(Date.now() / 86400000) * 86400}`);
  const hoy = topeDeHoy(tope, n);
  console.log(`== Hoy (UTC) van ${n} filas escritas; esta corrida puede escribir ${hoy} ==`);
  const runs = await query(`SELECT retailer, ts, products, status FROM runs WHERE ts >= ${Math.floor(Date.now() / 1000) - 120 * 86400}`);
  const { fallidas, usados } = correr({ tope: hoy, runs, lanzar: lanzarProceso, solo });
  console.log(`== FIN: ${usados} de ${hoy} filas del cupo${fallidas.length ? ` · fallaron: ${fallidas.join(', ')}` : ''} ==`);
  process.exit(fallidas.length ? 1 : 0);
}
