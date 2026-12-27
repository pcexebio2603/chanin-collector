// Con qué SKU se guarda un resultado del listado de Falabella. Función pura.
//
// El listado muestra cada producto con UNA talla o color representante, y ése cambia con el orden
// pedido y cuando la talla se agota. Medido el 2026-12-27 en Zapatos Hombre: al fijar el orden, 93 de
// 317 productos volvieron con otro SKU y el mismo precio. Guardar siempre el representante partiría el
// historial: fichas nuevas desde cero y las viejas congeladas en su último precio.
//
// El resultado trae las demás tallas que se ofrecen, cada una con su precio. Las que YA seguimos y
// tienen exactamente los mismos precios que el representante se actualizan con él. Si el precio es
// otro no se tocan: sería apuntarle a un SKU el precio de otro.
const tallas = (p) => (p.variants ?? []).flatMap((v) => v.options ?? []).flatMap((o) => o.sizes ?? []);
const precios = (t) => JSON.stringify((t.prices ?? []).map((x) => [x.icons, x.crossed, x.price]));

export function skusAGuardar(p, conocido) {
  const rep = String(p.skuId ?? p.productId ?? '');
  const todas = tallas(p);
  const suya = todas.find((t) => String(t.variant) === rep);
  if (!suya || !(suya.prices ?? []).length) return [rep];
  const hermanas = [...new Set(
    todas
      .filter((t) => String(t.variant) !== rep && conocido(String(t.variant)) && precios(t) === precios(suya))
      .map((t) => String(t.variant))
  )];
  return conocido(rep) || !hermanas.length ? [rep, ...hermanas] : hermanas;
}
