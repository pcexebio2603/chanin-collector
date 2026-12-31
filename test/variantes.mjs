import assert from 'node:assert/strict';
import { skusAGuardar } from '../falabella/variantes.js';
const t = (variant, price, cmr) => ({ variant, available: true, prices: [
  ...(cmr ? [{ icons: 'cmr-icon', crossed: false, price: [cmr] }] : []), { icons: '', crossed: false, price: [price] }] });
const prod = (skuId, ...sizes) => ({ productId: '1', skuId, variants: [{ type: 'COLOR', options: [{ sizes }] }, { type: 'SIZES', options: [{ value: '42' }] }] });
const con = (...s) => (x) => s.includes(x);

assert.deepEqual(skusAGuardar(prod('B', t('A', '109'), t('B', '109')), con('A')), ['A']);
console.log('OK   si ya seguimos otra talla al mismo precio, no nace una ficha nueva');
assert.deepEqual(skusAGuardar(prod('B', t('A', '109'), t('B', '109')), con('A', 'B')), ['B', 'A']);
console.log('OK   todas las tallas que seguimos se actualizan a la vez');
assert.deepEqual(skusAGuardar(prod('B', t('A', '99'), t('B', '109')), con('A')), ['B']);
assert.deepEqual(skusAGuardar(prod('B', t('A', '109', '89'), t('B', '109')), con('A')), ['B']);
console.log('OK   si el precio o el de tarjeta difiere, cada talla va por separado');
assert.deepEqual(skusAGuardar(prod('B', t('A', '109'), t('B', '109')), con()), ['B']);
assert.deepEqual(skusAGuardar({ productId: '7', variants: [{ type: 'COLOR', options: [] }] }, con()), ['7']);
assert.deepEqual(skusAGuardar(prod('Z', t('A', '109')), con('A')), ['Z']);
console.log('OK   sin tallas, sin hermanas conocidas o sin su propia talla: como siempre');

assert.deepEqual(skusAGuardar(prod('B', t('B', '109')), con('B'), () => 'A'), ['B']);
assert.deepEqual(skusAGuardar(prod('B', t('A', '109'), t('B', '109')), con('A'), () => 'X'), ['A']);
assert.deepEqual(skusAGuardar(prod('B', t('B', '109')), con('A'), () => 'A'), ['A']);
console.log('OK   la ficha hermana sólo se busca si ni la talla ni las listadas se siguen');
