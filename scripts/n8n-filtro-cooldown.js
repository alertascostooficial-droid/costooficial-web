const AFFILIATE_TAG = '1591846447-20';
const now = Date.now();
const resultados = [];

for (const item of $input.all()) {
  const d = item.json;

  if (!d.activo || !d.en_stock) continue;

  const precio = Number(d.precio_detectado);
  const msrp = Number(d.msrp_mxn);
  if (!Number.isFinite(precio) || precio <= 0 || precio > msrp) continue;

  const vendedorReq = String(d.vendedor_requerido || 'Amazon Mexico').toLowerCase().trim();
  const vendedorAct = String(d.vendedor_actual || '').toLowerCase().trim();
  if (vendedorAct !== vendedorReq) continue;

  const cooldownMs = (Number(d.cooldown_min) || 60) * 60 * 1000;
  const umbralPct = Number(d.umbral_baja_pct) || 5;
  const ultimaAlerta = d.ultima_alerta_iso ? Date.parse(d.ultima_alerta_iso) : 0;
  const ultimoPrecio = Number(d.ultimo_precio_alertado);

  const enCooldown = ultimaAlerta > 0 && (now - ultimaAlerta) < cooldownMs;
  const bajoSignificativo =
    Number.isFinite(ultimoPrecio) &&
    ultimoPrecio > 0 &&
    precio <= ultimoPrecio * (1 - umbralPct / 100);

  if (enCooldown && !bajoSignificativo) continue;

  const urlAfiliado = `https://www.amazon.com.mx/dp/${d.asin}?tag=${encodeURIComponent(AFFILIATE_TAG)}`;
  const mensaje = [
    `🔔 ${d.nombre}`,
    `Precio: $${precio.toFixed(2)} MXN (MSRP: $${msrp} MXN)`,
    `Vendedor: ${d.vendedor_actual}`,
    `Comprar: ${urlAfiliado}`,
    `Aviso: Enlace de afiliado en costoficial.com`
  ].join('\n');

  resultados.push({
    json: {
      ...d,
      url_afiliado: urlAfiliado,
      alerta_timestamp_iso: new Date(now).toISOString(),
      mensaje_difusion: mensaje
    }
  });
}

return resultados;
