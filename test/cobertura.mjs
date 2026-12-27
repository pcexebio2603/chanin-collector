// Los casos son corridas reales: los tres avisos falsos, la caída real y el peor vaivén sin errores.
import assert from 'node:assert/strict';
import { caida, mediana, umbral } from '../cobertura.js';

for (const [vistos, vara] of [[129880, 137014], [131236, 138939], [131147, 139080]])
  assert.equal(caida('falabella', vistos, vara).avisar, false, `${vistos} de ${vara} es vaivén, no caída`);
console.log('OK   los avisos del 18-oct, 25-oct y 1-nov (Falabella) ya no saltan');

assert.equal(caida('falabella', 784, 1000).avisar, true);
assert.equal(caida('falabella', 90000, 126907).avisar, true);
console.log('OK   una caída real de Falabella (78.4%, 71%) sigue avisando');

for (const t of ['oechsle', 'plazavea', 'promart']) {
  assert.equal(umbral(t), 0.95);
  assert.equal(caida(t, 940, 1000).avisar, true);
}
console.log('OK   las tiendas VTEX conservan el 95%');

assert.equal(mediana([3, 1, 2]), 2);
assert.equal(mediana([4, 1, 3, 2]), 3); // 2.5 redondeado, como antes
assert.equal(caida('falabella', 10, undefined).avisar, false);
console.log('OK   mediana igual que antes; sin historial no avisa');
