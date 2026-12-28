// Un proceso de recolección le dice al reparto (correr.js) cuántas filas gastó del cupo.
import fs from 'node:fs';

export function anotarCupo(filas) {
  if (process.env.CUPO_FILE) fs.writeFileSync(process.env.CUPO_FILE, String(filas));
}
