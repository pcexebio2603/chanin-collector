// Un proceso de recolección le dice al reparto (correr.js) cuántos cambios gastó del cupo.
import fs from 'node:fs';

export function anotarCupo(cambios) {
  if (process.env.CUPO_FILE) fs.writeFileSync(process.env.CUPO_FILE, String(cambios));
}
