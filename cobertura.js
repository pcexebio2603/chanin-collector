// ¿La última corrida de una tienda vio MENOS catálogo del normal? Funciones puras, para poder
// probarlas sin tocar D1. Las usa weekly-check-d1.js.
//
// El umbral es POR TIENDA porque no todas oscilan igual. Medido el 2026-12-27 sobre todas las
// corridas guardadas, cada una contra la mediana de sus 6 anteriores:
//   · Falabella, 205 corridas: las que terminaron con CERO errores bajan hasta el 92.8%. Con 95%
//     habrían avisado 13; con 90%, sólo una: la única mala de verdad (78.4%, 10 categorías caídas).
//     El resultado es el mismo con cualquier umbral entre 85% y 90%, así que no depende de la
//     elección. Los tres avisos de octubre y noviembre (94.8%, 94.5% y 94.3%) eran ese vaivén.
//   · Las tres VTEX, ~214 corridas cada una: con 95% avisan 2, 2 y 5. Se quedan como estaban.
const COBERTURA_MINIMA = 0.95;
const POR_TIENDA = { falabella: 0.9 };

export const umbral = (tienda) => POR_TIENDA[tienda] ?? COBERTURA_MINIMA;

export function mediana(vals) {
  const v = [...vals].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}

export function caida(tienda, vistos, vara) {
  const cobertura = vara ? vistos / vara : 1;
  return { pct: (cobertura * 100).toFixed(1), avisar: cobertura < umbral(tienda) };
}
