import { createHmac, timingSafeEqual } from "node:crypto";
import type { Express } from "express";
import { pool } from "./db";

const PREVIEW_PATH = "/api/whatsapp/product-preview/";
const PREVIEW_VALIDITY_SECONDS = 30 * 24 * 60 * 60;

function previewSecret() {
  return process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET || process.env.META_APP_SECRET;
}

function appOrigin() {
  return new URL(process.env.PUBLIC_APP_URL || "https://www.tajergrow.com").origin;
}

function previewSignature(payload: string, secret: string) {
  return createHmac("sha256", secret).update("whatsapp-product-preview:" + payload).digest("base64url");
}

/** Identify the order's actual boutique without borrowing another connection. */
export async function getOrderShopName(storeId: number, orderId: number): Promise<string | null> {
  const result = await pool.query(`
    SELECT o.magasin_id, o.integration_id, o.source, account.name AS account_name,
      magasin.id AS valid_magasin_id, magasin.name AS magasin_name,
      integration.id AS valid_integration_id, integration.connection_name, integration.credentials,
      integration_magasin.name AS integration_magasin_name,
      EXISTS (SELECT 1 FROM stores sibling WHERE sibling.owner_id=account.owner_id AND sibling.id<>account.id) AS has_other_shops
    FROM orders o
    JOIN stores account ON account.id=o.store_id
    LEFT JOIN stores magasin ON magasin.id=o.magasin_id
      AND (magasin.id=account.id OR magasin.owner_id=account.owner_id)
    LEFT JOIN LATERAL (
      SELECT i.id, i.magasin_id, i.connection_name, i.credentials FROM store_integrations i
      WHERE i.store_id=o.store_id AND i.provider=o.source AND i.type IN ('store', 'webhook')
        AND (i.id=o.integration_id OR (o.integration_id IS NULL
          AND (o.magasin_id IS NULL OR i.magasin_id=o.magasin_id
            OR (o.magasin_id=o.store_id AND i.magasin_id IS NULL))))
        AND (i.magasin_id IS NULL OR i.magasin_id=account.id OR EXISTS (
          SELECT 1 FROM stores owned WHERE owned.id=i.magasin_id AND owned.owner_id=account.owner_id))
      LIMIT 2
    ) integration ON true
    LEFT JOIN stores integration_magasin ON integration_magasin.id=integration.magasin_id
    WHERE o.store_id=$1 AND o.id=$2`, [storeId, orderId]);
  const row = result.rows[0];
  if (!row || (row.magasin_id != null && row.valid_magasin_id == null)) return null;
  const cleanName = (value: unknown) => typeof value === "string" ? value.trim() || null : null;
  // An explicitly assigned child boutique is authoritative.
  if (row.valid_magasin_id && row.valid_magasin_id !== storeId && row.integration_id == null) return cleanName(row.magasin_name);
  if (result.rows.length === 1 && row.valid_integration_id) {
    const configuredShop = cleanName(row.integration_magasin_name);
    if (configuredShop && configuredShop !== cleanName(row.account_name)) return configuredShop;
    const connectionName = cleanName(row.connection_name);
    if (connectionName && !/^(?:woocommerce|wordpress|shopify|youcan|lightfunnels|storeep|magento|google sheets|connection|connexion|boutique(?: youcan)?)(?:\s+[-—]?\s*\d+)?$/i.test(connectionName)) return connectionName;
    // Older WooCommerce API connections saved their website but no name.
    try {
      const credentials = JSON.parse(row.credentials || "{}");
      const site = credentials.storeUrl || credentials.youcanShopDomain || credentials.shopDomain;
      if (typeof site === "string" && site.trim()) {
        const url = new URL(site.includes("://") ? site : "https://" + site);
        if (/^https?:$/.test(url.protocol)) return url.hostname.replace(/^www\./i, "");
      }
    } catch { /* Missing or malformed integration metadata. */ }
    if (configuredShop) return configuredShop;
  }
  if (row.valid_magasin_id && row.valid_magasin_id !== storeId) return cleanName(row.magasin_name);
  if (row.integration_id != null && !row.valid_integration_id) return null;
  if (row.valid_magasin_id === storeId || (!row.has_other_shops && result.rows.length === 1)
      || ["manual", "whatsapp"].includes(row.source)) return cleanName(row.account_name);
  return null;
}

export function orderProductPreviewUrl(storeId: number, orderId: number, productId: number): string | null {
  const secret = previewSecret();
  if (!secret || ![storeId, orderId, productId].every(id => Number.isSafeInteger(id) && id > 0)) return null;
  const expires = Math.floor(Date.now() / 1000) + PREVIEW_VALIDITY_SECONDS;
  const payload = Buffer.from([storeId, orderId, productId, expires].join(".")).toString("base64url");
  return appOrigin() + PREVIEW_PATH + payload + "." + previewSignature(payload, secret);
}

function orderFromPreviewToken(token: string): [number, number, number] | null {
  const secret = previewSecret();
  const parts = /^([A-Za-z0-9_-]{1,96})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!secret || !parts) return null;
  const [, payload, signature] = parts;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(previewSignature(payload, secret)))) return null;
  const [storeId, orderId, productId, expires] = Buffer.from(payload, "base64url").toString("utf8").split(".").map(Number);
  if (![storeId, orderId, productId, expires].every(id => Number.isSafeInteger(id) && id > 0) || expires <= Date.now() / 1000) return null;
  return [storeId, orderId, productId];
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function mediaUrls(storeId: number, list: unknown, fallback?: unknown) {
  const urls = Array.isArray(list) && list.length ? list : [fallback];
  return [...new Set(urls.flatMap(value => {
    if (typeof value !== "string" || !value.trim()) return [];
    try {
      const url = new URL(value, appOrigin());
      if (url.protocol !== "https:" || url.username || url.password) return [];
      if (url.origin === appOrigin() && !url.pathname.startsWith("/uploads/")) return [];
      const whatsappUpload = url.pathname.match(/^\/uploads\/whatsapp\/([^/]+)\//);
      if (url.origin === appOrigin() && whatsappUpload && whatsappUpload[1] !== String(storeId)) return [];
      return [escapeHtml(url.href)];
    } catch { return []; }
  }))].slice(0, 12);
}

export function registerWhatsAppOrderPreview(app: Express) {
  app.get(PREVIEW_PATH + ":token", async (req, res) => {
    res.set({
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; media-src https:; frame-ancestors 'none'",
    });
    const ids = orderFromPreviewToken(req.params.token);
    if (!ids) return res.status(404).send("هاد الرابط ما بقاش صالح.");
    try {
      const [storeId, orderId, productId] = ids;
      const result = await pool.query(`
        SELECT p.name, coalesce(nullif(p.whatsapp_description,''), nullif(p.description_darija,''), p.description) AS description,
          p.whatsapp_image_urls, p.whatsapp_image_url, p.image_url,
          p.whatsapp_video_urls, p.whatsapp_video_url, p.whatsapp_audio_urls, p.whatsapp_audio_url
        FROM orders o JOIN order_items item ON item.order_id=o.id
        JOIN products p ON p.id=item.product_id AND p.store_id=o.store_id
        WHERE o.store_id=$1 AND o.id=$2 AND p.id=$3 LIMIT 1`, [storeId, orderId, productId]);
      const product = result.rows[0];
      if (!product) return res.status(404).send("معلومات هاد المنتج ما متوفراش.");
      const name = escapeHtml(product.name || "المنتج");
      const description = product.description ? `<p dir="auto">${escapeHtml(product.description)}</p>` : "";
      const images = mediaUrls(storeId, product.whatsapp_image_urls, product.whatsapp_image_url || product.image_url);
      const videos = mediaUrls(storeId, product.whatsapp_video_urls, product.whatsapp_video_url);
      const audio = mediaUrls(storeId, product.whatsapp_audio_urls, product.whatsapp_audio_url);
      return res.type("html").send(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title>
        <style>body{margin:0;background:#f6f7f6;color:#153127;font:1rem system-ui}main{max-width:640px;margin:auto;padding:24px}h1{font-size:1.6rem}p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8}img,video,audio{display:block;max-width:100%;width:100%;margin:16px 0;border-radius:12px}</style>
        <main><h1>${name}</h1>${description}
        ${images.map(src => `<img src="${src}" alt="${name}" loading="lazy">`).join("")}
        ${videos.map(src => `<video controls playsinline preload="metadata" src="${src}" aria-label="فيديو المنتج"></video>`).join("")}
        ${audio.map(src => `<audio controls preload="none" src="${src}" aria-label="أوديو المنتج"></audio>`).join("")}
        </main></html>`);
    } catch {
      return res.status(503).send("معلومات المنتج غير متوفرة دابا. عاود جرب من بعد.");
    }
  });
}
