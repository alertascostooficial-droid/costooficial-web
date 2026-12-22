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
  process.env.CREATORS_API_URL || "https://creatorsapi.amazon/catalog/v1/items"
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
          itemIds: batch,
          resources: [
            "Offers.Listings.Price",
            "Offers.Listings.MerchantInfo",
            "Offers.Listings.Availability.Message",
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
      const items = json?.ItemsResult?.Items || json?.items || [];

      for (const item of items) {
        const asin = String(item?.ASIN || item?.asin || "").toUpperCase();
        const listing = item?.Offers?.Listings?.[0];
        const priceAmount =
          listing?.Price?.Amount ??
          listing?.Price?.Savings?.Amount ??
          null;
        const merchant = listing?.MerchantInfo?.Name || null;
        const soldByAmazon =
          typeof merchant === "string" && merchant.toLowerCase().includes("amazon");
        const availability = listing?.Availability?.Message || null;

        if (asin) {
          offersByAsin.set(asin, {
            price_mxn: typeof priceAmount === "number" ? priceAmount : null,
            merchant,
            sold_by_amazon: soldByAmazon,
            availability,
            affiliate_url: `https://${MARKETPLACE}/dp/${asin}?tag=${encodeURIComponent(PARTNER_TAG)}`,
          });
        }
      }
    } catch (err) {
      apiStatus = "NETWORK_ERROR";
      console.warn(`[creators-api] Error de red en lote: ${err.message}`);
    }
  }

  return { offersByAsin, apiStatus
