import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const ROOT = process.cwd();
const ASINS_PATH = path.join(ROOT, "data", "asins.json");
const STATE_PATH = path.join(ROOT, "data", "drops-state.json");
const OUTPUT_PATH = path.join(ROOT, "data", "drops-status.json");
const LEGACY_FILTER_PATH = path.join(ROOT, "scripts", "n8n-filtro-cooldown.js");

const PARTNER_TAG = (process.env.AMAZON_PARTNER_TAG || "1591846447-20").trim();
const ACCESS_KEY = (process.env.PAAPI_ACCESS_KEY || "").trim();
const SECRET_KEY = (process.env.PAAPI_SECRET_KEY || "").trim();

// Credenciales v3.1 (amzn1.application-oa2-client...) usan Login with Amazon (LwA)
const OAUTH_TOKEN_URL = (
  process.env.CREATORS_OAUTH_URL || "https://api.amazon.com/auth/o2/token"
).trim();
const OAUTH_SCOPE = (process.env.CREATORS_OAUTH_SCOPE || "").trim();
const CREATORS_API_URL = (
  process.env.CREATORS_API_URL || "https://creatorsapi.amazon/catalog/v1/getItems"
).trim();
const MARKETPLACE = (process.env.AMAZON_MARKETPLACE || "www.amazon.com.mx").trim();

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[warn] No se pudo leer ${filePath}: ${err.message}`);
    return fallback;
  }
}

function normalizeCatalog(rawCatalog) {
  const list = Array.isArray(rawCatalog)
    ? rawCatalog
    : Array.isArray(rawCatalog?.items)
      ? rawCatalog.items
      : [];

  return list
    .map((entry) => {
      if (typeof entry === "string") {
        return { asin: entry.trim().toUpperCase() };
      }
      const asin = String(entry?.asin || entry?.ASIN || "").trim().toUpperCase();
      if (!asin) return null;
      return {
        ...entry,
        asin,
        msrp_mxn: Number(entry?.msrp_mxn ?? entry?.msrp ?? 0) || null,
        cooldown_min: Number(entry?.cooldown_min ?? entry?.cooldown ?? 60) || 60,
        umbral_baja_pct: Number(entry?.umbral_baja_pct ?? entry?.discount_pct ?? 0) || 0,
      };
    })
    .filter(Boolean);
}

async function fetchCreatorsOAuthToken() {
  const clientId = ACCESS_KEY.trim();
  const clientSecret = SECRET_KEY.trim();

  if (!clientId || !clientSecret) {
    return { ok: false, reason: "MISSING_CREDENTIALS", token: null };
  }

  const isCognito = OAUTH_TOKEN_URL.includes("amazoncognito.com");
  const params = {
    grant_type: "client_credentials",
    scope: OAUTH_SCOPE || (isCognito ? "creatorsapi/default" : "creatorsapi::default"),
  };

  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  if (isCognito) {
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    headers.Authorization = `Basic ${basicAuth}`;
  } else {
    params.client_id = clientId;
    params.client_secret = clientSecret;
  }

  const body = new URLSearchParams(params);

  try {
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers,
      body,
    });

    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        reason: `OAUTH_HTTP_${res.status}`,
        detail: text.slice(0, 300),
        token: null,
      };
    }

    const data = JSON.parse(text);
    return {
      ok: Boolean(data?.access_token),
      reason: data?.access_token ? "OK" : "NO_ACCESS_TOKEN",
      token: data?.access_token || null,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "OAUTH_NETWORK_ERROR",
      detail: err.message,
      token: null,
    };
  }
}

function chunkArray(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function extractOfferFromItem(item, asin) {
  const listings =
    item?.offersV2?.listings ||
    item?.OffersV2?.Listings ||
    item?.Offers?.Listings ||
    [];
  const listing = listings[0] || null;

  const priceAmount =
    listing?.price?.money?.amount ??
    listing?.price?.amount ??
    listing?.Price?.Amount ??
    listing?.Price?.Savings?.Amount ??
    null;

  const merchant =
    listing?.merchantInfo?.name ??
    listing?.MerchantInfo?.Name ??
    null;

  const soldByAmazon =
    typeof merchant === "string" && merchant.toLowerCase().includes("amazon");

  const availability =
    listing?.availability?.message ??
    listing?.availability?.maxOrderQuantity ??
    listing?.Availability?.Message ??
    null;

  return {
    price_mxn: typeof priceAmount === "number" ? priceAmount : null,
    merchant,
    sold_by_amazon: soldByAmazon,
    availability,
    affiliate_url:
      item?.detailPageURL ||
      `https://${MARKETPLACE}/dp/${asin}?tag=${encodeURIComponent(PARTNER_TAG)}`,
  };
}

async function fetchCreatorsOffers(asins, accessToken) {
  const offersByAsin = new Map();
  let apiStatus = "SKIPPED";

  if (!accessToken) {
    return { offersByAsin, apiStatus: "NO_TOKEN" };
  }

  const batches = chunkArray(asins, 10);
  for (const batch of batches) {
    try {
      const res = await fetch(CREATORS_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "x-marketplace": MARKETPLACE,
        },
        body: JSON.stringify({
          partnerTag: PARTNER_TAG,
          marketplace: MARKETPLACE,
          itemIdType: "ASIN",
          itemIds: batch,
          resources: [
            "offersV2.listings.price",
            "offersV2.listings.merchantInfo",
            "offersV2.listings.availability",
            "itemInfo.title",
          ],
        }),
      });

      const rawText = await res.text();
      if (!res.ok) {
        const isEligibility =
          rawText.includes("AssociateNotEligible") ||
          rawText.includes("AccessDenied") ||
          res.status === 401 ||
          res.status === 403;

        apiStatus = isEligibility ? "PENDING_ELIGIBILITY" : `HTTP_${res.status}`;
        console.warn(`[creators-api] Lote falló (${res.status}): ${rawText.slice(0, 250)}`);
        continue;
      }

      apiStatus = "OK";
      const json = JSON.parse(rawText);
      const items =
        json?.itemResults?.items ||
        json?.ItemsResult?.Items ||
        json?.items ||
        [];

      if (Array.isArray(json?.errors) && json.errors.length > 0) {
        console.warn(
          `[creators-api] Errores parciales: ${JSON.stringify(json.errors).slice(0, 250)}`
        );
      }

      for (const item of items) {
        const asin = String(item?.asin || item?.ASIN || "").toUpperCase();
        if (asin) {
          offersByAsin.set(asin, extractOfferFromItem(item, asin));
        }
      }
    } catch (err) {
      apiStatus = "NETWORK_ERROR";
      console.warn(`[creators-api] Error de red en lote: ${err.message}`);
    }
  }

  return { offersByAsin, apiStatus };
}

function tryLoadLegacyFilter() {
  if (!fs.existsSync(LEGACY_FILTER_PATH)) return null;
  try {
    const mod = require(LEGACY_FILTER_PATH);
    if (typeof mod === "function") return mod;
    if (typeof mod?.evaluateDrop === "function") return mod.evaluateDrop;
    if (typeof mod?.filterCooldown === "function") return mod.filterCooldown;
    return null;
  } catch {
    return null;
  }
}

function evaluateDropFallback(item, prevState, nowMs) {
  const cooldownMs = (item.cooldown_min || 60) * 60 * 1000;
  const lastAlertMs = prevState?.last_alert_at ? Date.parse(prevState.last_alert_at) : 0;
  const inCooldown = lastAlertMs > 0 && nowMs - lastAlertMs < cooldownMs;

  const hasPrice = typeof item.price_mxn === "number" && item.price_mxn > 0;
  const withinMsrp = !item.msrp_mxn || (hasPrice && item.price_mxn <= item.msrp_mxn);
  const eligible = Boolean(hasPrice && item.sold_by_amazon && withinMsrp && !inCooldown);

  return {
    eligible,
    reason: !hasPrice
      ? "NO_PRICE"
      : !item.sold_by_amazon
        ? "NOT_SOLD_BY_AMAZON"
        : !withinMsrp
          ? "ABOVE_MSRP"
          : inCooldown
            ? "IN_COOLDOWN"
            : "ALERT_READY",
  };
}

async function main() {
  const now = new Date();
  const nowMs = now.getTime();

  const catalog = normalizeCatalog(readJsonSafe(ASINS_PATH, []));
  const prevState = readJsonSafe(STATE_PATH, { items: {} });
  const stateItems = prevState?.items && typeof prevState.items === "object" ? prevState.items : {};

  console.log(`[runner] ASINs cargados: ${catalog.length} | Tag: ${PARTNER_TAG}`);

  const oauth = await fetchCreatorsOAuthToken();
  console.log(`[oauth] Estado: ${oauth.reason}`);
  if (!oauth.ok && oauth.detail) console.log(`[oauth] Detalle: ${oauth.detail}`);

  const { offersByAsin, apiStatus } = await fetchCreatorsOffers(
    catalog.map((c) => c.asin),
    oauth.token
  );
  console.log(`[creators-api] Estado: ${apiStatus} | Ofertas recibidas: ${offersByAsin.size}`);

  const legacyFilter = tryLoadLegacyFilter();
  const merged = [];
  const alertsReady = [];
  const nextStateItems = { ...stateItems };

  for (const baseItem of catalog) {
    const offer = offersByAsin.get(baseItem.asin) || {
      price_mxn: null,
      merchant: null,
      sold_by_amazon: false,
      availability: null,
      affiliate_url: `https://${MARKETPLACE}/dp/${baseItem.asin}?tag=${encodeURIComponent(PARTNER_TAG)}`,
    };

    const prevItemState = stateItems[baseItem.asin] || {};
    const combined = {
      ...baseItem,
      ...offer,
      last_checked_at: now.toISOString(),
    };

    let decision;
    if (legacyFilter) {
      try {
        decision = legacyFilter(combined, prevItemState, nowMs);
      } catch {
        decision = evaluateDropFallback(combined, prevItemState, nowMs);
      }
    } else {
      decision = evaluateDropFallback(combined, prevItemState, nowMs);
    }

    const eligible = Boolean(decision?.eligible);
    const reason = decision?.reason || (eligible ? "ALERT_READY" : "FILTERED");

    nextStateItems[baseItem.asin] = {
      last_price_mxn: combined.price_mxn ?? prevItemState.last_price_mxn ?? null,
      last_checked_at: now.toISOString(),
      last_alert_at: eligible ? now.toISOString() : prevItemState.last_alert_at || null,
    };

    const row = { ...combined, eligible, reason };
    merged.push(row);
    if (eligible) alertsReady.push(row);
  }

  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ updated_at: now.toISOString(), items: nextStateItems }, null, 2) + "\n"
  );

  const output = {
    updated_at: now.toISOString(),
    marketplace: MARKETPLACE,
    partner_tag: PARTNER_TAG,
    oauth_status: oauth.reason,
    api_status: apiStatus,
    total_asins: catalog.length,
    alerts_ready_count: alertsReady.length,
    alerts_ready: alertsReady,
    items: merged,
  };

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + "\n");
  console.log(`[runner] Listo. Alertas elegibles: ${alertsReady.length}`);
}

main().catch((err) => {
  console.error(`[fatal] ${err.message}`);
  process.exit(1);
});
