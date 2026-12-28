// Chequeo semanal del colector, versión nube (GitHub Actions + D1). Encapsula el juicio
// del "chequeo de 5 minutos" que antes corría en local contra SQLite:
//   1. La cobertura de historial ("días") creció vs. el chequeo anterior.
//   2. La última corrida de cada retailer dice 'ok'.
//   3. Los 4 retailers (oechsle, plazavea, promart, falabella) siguen presentes.
//   4. Frescura: la última corrida de cada retailer es reciente.
//   5. La última corrida trajo cambios (una corrida sana rara vez trae 0 cambios; nota, no warn).
// El estado previo vive en la tabla `checks` de la propia D1 (el runner es efímero).
// Uso: node weekly-check-d1.js [--dry]   (exit 0 = PASS, 1 = WARN → el workflow falla → email)
// --dry: evalúa y reporta pero NO registra el chequeo (para probar sin mover la línea base).
import fs from 'node:fs';
import { query, exec } from './d1-client.js';
import { caida, mediana } from './cobertura.js';
import { RETAILERS as TIENDAS } from './schema-v2.js';

const DRY = process.argv.includes('--dry');

const RETAILERS = ['oechsle', 'plazavea', 'promart', 'falabella'];
const FRESH_DAYS = 3; // con el tope de escritura una tienda puede esperar a que se completen las que van antes (ver correr.js)

const now = new Date();
const today = now.toISOString().slice(0, 10);

await exec(
  `CREATE TABLE IF NOT EXISTS checks (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     date TEXT NOT NULL,
     dias_total INTEGER NOT NULL,
     detail TEXT,
     verdict TEXT NOT NULL
   )`
);

// Estado previo (último chequeo registrado)
const prevRows = await query(`SELECT date, dias_total, detail FROM checks ORDER BY id DESC LIMIT 1`);
const prev = prevRows[0] ?? null;

// Cobertura: cuántos días distintos llevamos midiendo cada retailer.
//
// Salía de contar fechas distintas sobre `price_points` con dos JOINs — un ESCANEO COMPLETO de la
// tabla grande cada domingo. Con el cupo diario de D1 en 5M filas (Cloudflare empezó a aplicarlo
// el 1-sep-2026) eso solo ya era una fracción enorme del presupuesto, y el 6-sep contribuyó a
// tumbar la API pública. El mismo dato sale de `runs`, que tiene cientos de filas: **790 filas
// leídas en vez de millones**, medido.
//
// OJO CON LA DISCONTINUIDAD: los dos métodos no dan lo mismo. `runs` sólo existe desde el 17-jul
// y los precios desde el 13-jul, así que el método nuevo no cuenta esos primeros días: 208 días
// totales contra los ~223 que habría dado el viejo. Como el chequeo sólo mira que el número
// CREZCA respecto del anterior (195 el 30-ago), el cambio no dispara un aviso falso, y a partir
// del próximo chequeo ambos lados de la comparación usan el mismo método.
const diasByRetailer = {};
let diasTotal = 0;
for (const r of await query(
  `SELECT rt.name AS retailer, COUNT(DISTINCT date(r.ts, 'unixepoch')) dias
   FROM runs r JOIN retailers rt ON rt.name = r.retailer
   GROUP BY rt.name`
)) {
  diasByRetailer[r.retailer] = r.dias;
  diasTotal += r.dias;
}

// Última corrida por retailer
const lastRunByRetailer = {};
for (const r of await query(
  `SELECT r.retailer, r.ts, r.status, r.products, r.changes, r.errors
   FROM runs r JOIN (SELECT retailer, MAX(id) mid FROM runs GROUP BY retailer) m ON r.id = m.mid`
)) {
  lastRunByRetailer[r.retailer] = r;
}

// Vara de cobertura: la MEDIANA de las últimas corridas de cada retailer, no la anterior suelta.
//
// Se comparaba contra la corrida inmediatamente anterior, y eso hacía sonar la alarma por ruido
// conocido. Medido el 2026-08-02 sobre las 12 últimas corridas de Falabella: oscila entre 125,889
// y 136,128 SKUs —un 8.1%— sin tendencia alguna, porque su listado pagina hasta 150 páginas y el
// marketplace entra y sale. Con esa oscilación y un umbral del 95%, basta que a una corrida alta
// le siga una baja para disparar el aviso: pasó el 28-jul (94.9%), el 30-jul (95.3%), el 1-ago
// (93.7%) y el 2-ago (93.4%), las cuatro sin que se perdiera nada.
//
// La mediana de seis corridas (~3 días) absorbe el vaivén y sigue viendo una caída de verdad: hoy
// da 126,907 y la última corrida es el 99.2% de eso, sin aviso; un derrumbe a 90k sería el 71% y
// avisaría igual. Se mantiene el criterio de NO anclar al máximo histórico, por lo de siempre:
// los catálogos encogen solos (promart 87,425 → 82,283 en cinco días con cero errores).
const VENTANA_VARA = 6;
// Una tienda que cambió qué recolecta no se compara con sus corridas de antes (ver schema-v2.js).
const soloAlcanceActual = Object.values(TIENDAS).filter((t) => t.alcance)
  .map((t) => ` AND NOT (retailer = '${t.name}' AND ts < ${t.alcance.desde})`).join('');
const varaByRetailer = {};
{
  const filas = await query(
    `SELECT retailer, products FROM (
       SELECT retailer, products, ROW_NUMBER() OVER (PARTITION BY retailer ORDER BY id DESC) rk
       FROM runs WHERE status <> 'tope'${soloAlcanceActual}
     ) WHERE rk BETWEEN 2 AND ${VENTANA_VARA + 1}`
  );
  const porRetailer = {};
  for (const f of filas) (porRetailer[f.retailer] ??= []).push(f.products);
  for (const [r, vals] of Object.entries(porRetailer)) varaByRetailer[r] = mediana(vals);
}

// Cuánta caída respecto a esa vara merece aviso lo decide cobertura.js, por tienda.

// Evaluación
const warns = [];
const notes = [];

if (prev && prev.date === today) {
  // Dos chequeos el mismo día: "días" no puede haber crecido y avisar por eso sería una falsa
  // alarma. Pasa al reejecutar a mano el chequeo del domingo.
  notes.push(`Ya hubo un chequeo hoy (${prev.date}); el crecimiento de "días" no se evalúa dos veces en la misma jornada.`);
} else if (prev) {
  if (diasTotal > prev.dias_total) {
    notes.push(`"días" creció: ${prev.dias_total} → ${diasTotal} (total sobre los ${RETAILERS.length} retailers).`);
  } else {
    warns.push(
      `"días" NO creció desde el último chequeo (${prev.date}): ${prev.dias_total} → ${diasTotal}. ` +
        `El colector podría no estar corriendo.`
    );
  }
} else {
  notes.push(`Primer chequeo en D1 — línea base "días" total = ${diasTotal}. El crecimiento se evalúa desde el próximo.`);
}

for (const r of RETAILERS) {
  const run = lastRunByRetailer[r];
  if (!run) {
    warns.push(`Retailer ${r}: sin ninguna corrida registrada.`);
    continue;
  }
  // El aviso se decide por COBERTURA, no por la etiqueta de estado. Las APIs VTEX devuelven
  // 400/500 intermitentes (promart sobre todo: 5 de sus últimas 12 corridas fueron "parcial"),
  // así que avisar por cualquier error suelto significaría un correo casi todas las semanas —
  // y un aviso que siempre suena es un aviso que se deja de leer.
  if (run.status === 'fallo') {
    warns.push(`Retailer ${r}: última corrida con estado "fallo".`);
  } else if (run.status === 'tope') {
    // Incompleta a propósito: llegó al tope de escritura que protege el cupo diario de D1.
    notes.push(`Retailer ${r}: última corrida cortada por el tope de escritura (${run.changes} cambios); sigue en la próxima.`);
  } else {
    const vara = varaByRetailer[r];
    const { pct, avisar } = caida(r, run.products, vara);
    if (avisar) {
      warns.push(
        `Retailer ${r}: vio ${run.products} SKUs, el ${pct}% de los ${vara} de la mediana de sus ` +
          `últimas ${VENTANA_VARA} corridas. Caída de cobertura, no ruido de la API.`
      );
    } else if (run.status === 'parcial') {
      notes.push(
        `Retailer ${r}: corrida "parcial" por ${run.errors} categoría(s) con error transitorio, ` +
          `pero conservó el ${pct}% de su cobertura habitual (${run.products} SKUs). Sin acción.`
      );
    }
  }
  const ageDays = (now - new Date(run.ts * 1000)) / 86400000; // runs.ts es epoch en segundos
  if (ageDays > FRESH_DAYS) {
    warns.push(`Retailer ${r}: última corrida hace ${ageDays.toFixed(1)} días (>${FRESH_DAYS}). ¿Actions dejó de correr?`);
  }
  if (run.status === 'ok' && run.changes === 0) {
    notes.push(`Retailer ${r}: última corrida ok pero 0 cambios — posible si nada varió, vigilar si se repite.`);
  }
}

const verdict = warns.length === 0 ? 'PASS' : 'WARN';

// Reporte
const lines = [];
lines.push(`# Chequeo semanal del colector — ${today}`);
lines.push('');
lines.push(`**Veredicto: ${verdict}**`);
lines.push('');
lines.push('## Cobertura de historial ("días")');
for (const r of RETAILERS) lines.push(`- ${r}: ${diasByRetailer[r] ?? 0} días`);
lines.push(`- **total: ${diasTotal}**`);
lines.push('');
lines.push('## Últimas corridas');
for (const r of RETAILERS) {
  const run = lastRunByRetailer[r];
  lines.push(
    run
      ? `- ${r}: ${run.status} · ${run.products} SKUs · ${run.changes} cambios · ${new Date(run.ts * 1000).toISOString().slice(0, 16)}`
      : `- ${r}: (sin corridas)`
  );
}
lines.push('');
if (notes.length) {
  lines.push('## Notas');
  for (const n of notes) lines.push(`- ${n}`);
  lines.push('');
}
if (warns.length) {
  lines.push('## ⚠️ Atención');
  for (const w of warns) lines.push(`- ${w}`);
  lines.push('');
}
const report = lines.join('\n');
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');

// Registrar este chequeo
if (!DRY) {
  await query(`INSERT INTO checks (date, dias_total, detail, verdict) VALUES (?, ?, ?, ?)`, [
    today,
    diasTotal,
    JSON.stringify({ diasByRetailer }),
    verdict,
  ]);
}

process.exit(verdict === 'PASS' ? 0 : 1);
