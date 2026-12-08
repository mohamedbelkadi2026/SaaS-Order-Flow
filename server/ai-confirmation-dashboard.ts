import type {Express} from 'express';
import {requireAuth} from './auth';
import {pool} from './db';

const orderChannel = (source: string) => `CASE lower(trim(${source}))
  WHEN 'whatsapp' THEN 'direct'
  WHEN 'woocommerce' THEN 'site'
  WHEN 'wordpress' THEN 'site'
  WHEN 'shopify' THEN 'site'
  WHEN 'youcan' THEN 'site'
  WHEN 'lightfunnels' THEN 'site'
  WHEN 'site' THEN 'site'
  ELSE 'other'
END`;

export const AI_DASHBOARD_SQL = `
WITH bounds AS (
  SELECT $2::date::timestamp AT TIME ZONE 'Africa/Casablanca' AS start_at,
    ($3::date + 1)::timestamp AT TIME ZONE 'Africa/Casablanca' AS end_at
), received_orders AS MATERIALIZED (
  SELECT o.id, o.order_number, o.customer_name, o.customer_city, o.source, o.status,
    (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Casablanca')::date AS day,
    ${orderChannel('o.source')} AS channel
  FROM orders o CROSS JOIN bounds b
  WHERE o.store_id = $1 AND o.created_at >= b.start_at AT TIME ZONE 'UTC'
    AND o.created_at < b.end_at AT TIME ZONE 'UTC'
), conversation_history AS (
  SELECT o.id AS order_id, c.id, c.created_at, c.confirmed_at, c.status, c.needs_attention, c.is_manual
  FROM received_orders o JOIN ai_conversations c ON c.store_id = $1 AND c.order_id = o.id
  UNION ALL
  SELECT o.id, c.id, c.created_at, c.confirmed_at, c.status, c.needs_attention, c.is_manual
  FROM ai_conversations c JOIN received_orders o ON o.id = c.created_order_id
  WHERE c.store_id = $1 AND c.order_id IS NULL
), conversation_stats AS (
  SELECT order_id, min(created_at) AS started, min(confirmed_at) AS confirmed,
    bool_or(status IN ('cancelled', 'canceled')) AS ai_cancelled,
    (array_agg(status ORDER BY id DESC))[1] AS latest_status,
    (array_agg(needs_attention ORDER BY id DESC))[1] AS latest_attention,
    (array_agg(is_manual ORDER BY id DESC))[1] AS latest_manual
  FROM conversation_history GROUP BY order_id
), assistant_orders AS (
  SELECT DISTINCT l.order_id FROM ai_logs l JOIN received_orders o ON o.id = l.order_id
  WHERE l.store_id = $1 AND l.role = 'assistant'
), orders_ai AS (
  SELECT o.*, c.started, c.confirmed,
    (c.confirmed IS NOT NULL OR a.order_id IS NOT NULL OR coalesce(c.ai_cancelled, false)) AS processed,
    coalesce(c.ai_cancelled, false) AS ai_cancelled,
    (coalesce(c.ai_cancelled, false) OR o.status IN ('annulé', 'annulé fake', 'annulé client')) AS cancelled,
    coalesce(c.latest_status = 'manual' OR c.latest_attention = 1 OR c.latest_manual = 1, false) AS attention,
    coalesce(c.latest_status IN ('send_failed', 'failed'), false) AS failed
  FROM received_orders o
  LEFT JOIN conversation_stats c ON c.order_id = o.id
  LEFT JOIN assistant_orders a ON a.order_id = o.id
), incoming AS (
  SELECT coalesce(context.channel, 'direct') AS channel, count(*)::int AS messages
  FROM bounds b JOIN meta_whatsapp_inbox m ON m.store_id = $1 AND m.created_at >= b.start_at AND m.created_at < b.end_at
  LEFT JOIN LATERAL (
    SELECT CASE WHEN o.id IS NULL THEN 'direct' ELSE ${orderChannel('o.source')} END AS channel
    FROM ai_conversations c
    LEFT JOIN orders o ON o.store_id = $1 AND o.id = coalesce(c.order_id, c.created_order_id)
    WHERE c.store_id = $1 AND c.meta_phone_number_id = m.phone_number_id
      AND c.customer_phone IN (m.phone, '+' || m.phone,
        regexp_replace(m.phone, '^212([0-9]{9})$', '0\\1'),
        regexp_replace(m.phone, '^212([0-9]{9})$', '+0\\1'))
      AND c.created_at <= m.created_at AT TIME ZONE 'UTC'
    ORDER BY c.created_at DESC, c.id DESC LIMIT 1
  ) context ON true
  GROUP BY coalesce(context.channel, 'direct')
), cohort AS (
  SELECT * FROM orders_ai WHERE $4 = 'all' OR channel = $4
), totals AS (
  SELECT (SELECT coalesce(sum(messages), 0)::int FROM incoming WHERE $4 = 'all' OR channel = $4) AS messages,
    count(*)::int AS received, count(*) FILTER (WHERE processed)::int AS processed,
    count(*) FILTER (WHERE confirmed IS NOT NULL)::int AS confirmed,
    count(*) FILTER (WHERE cancelled)::int AS cancelled, count(*) FILTER (WHERE ai_cancelled)::int AS "aiCancelled",
    count(*) FILTER (WHERE attention)::int AS attention, count(*) FILTER (WHERE failed)::int AS failed,
    count(*) FILTER (WHERE status = 'nouveau' AND processed AND confirmed IS NULL AND NOT cancelled AND NOT attention AND NOT failed)::int AS ongoing,
    round(100.0 * count(*) FILTER (WHERE confirmed IS NOT NULL) / nullif(count(*), 0), 1) AS rate,
    round(avg(extract(epoch FROM confirmed - started) / 60) FILTER (WHERE confirmed >= started), 1) AS "averageMinutes"
  FROM cohort
), daily AS (
  SELECT to_char(d.day, 'YYYY-MM-DD') AS date, count(c.id)::int AS received,
    count(c.id) FILTER (WHERE c.confirmed IS NOT NULL)::int AS confirmed
  FROM generate_series($2::date, $3::date, interval '1 day') d(day)
  LEFT JOIN cohort c ON c.day = d.day::date
  GROUP BY d.day ORDER BY d.day
), order_sources AS (
  SELECT channel, count(*)::int AS received, count(*) FILTER (WHERE processed)::int AS processed,
    count(*) FILTER (WHERE confirmed IS NOT NULL)::int AS confirmed,
    count(*) FILTER (WHERE cancelled)::int AS cancelled,
    count(*) FILTER (WHERE ai_cancelled)::int AS "aiCancelled"
  FROM orders_ai GROUP BY channel
), sources AS (
  SELECT s.channel AS name, coalesce(i.messages, 0) AS messages, coalesce(o.received, 0) AS received,
    coalesce(o.processed, 0) AS processed, coalesce(o.confirmed, 0) AS confirmed,
    coalesce(o.cancelled, 0) AS cancelled, coalesce(o."aiCancelled", 0) AS "aiCancelled"
  FROM (VALUES ('site'), ('direct'), ('other')) s(channel)
  LEFT JOIN order_sources o ON o.channel = s.channel LEFT JOIN incoming i ON i.channel = s.channel
  WHERE s.channel <> 'other' OR o.channel IS NOT NULL OR i.channel IS NOT NULL
), products_summary AS (
  SELECT coalesce(p.name, nullif(i.raw_product_name, ''), 'Produit non lié') AS name,
    count(DISTINCT c.id)::int AS received,
    count(DISTINCT c.id) FILTER (WHERE c.confirmed IS NOT NULL)::int AS confirmed
  FROM cohort c JOIN order_items i ON i.order_id = c.id
  LEFT JOIN products p ON p.id = i.product_id AND p.store_id = $1
  GROUP BY 1 ORDER BY received DESC, name LIMIT 10
), recent AS (
  SELECT id, order_number AS "orderNumber", customer_name AS name, customer_city AS city, channel, source, status,
    confirmed IS NOT NULL AS "confirmedByAi", attention, failed, cancelled, processed
  FROM cohort ORDER BY id DESC LIMIT 20
)
SELECT json_build_object('summary', (SELECT row_to_json(t) FROM totals t),
  'daily', (SELECT json_agg(d) FROM daily d),
  'sources', (SELECT json_agg(s) FROM sources s),
  'products', coalesce((SELECT json_agg(p) FROM products_summary p), '[]'::json),
  'recent', coalesce((SELECT json_agg(r) FROM recent r), '[]'::json)) AS dashboard`;

export function aiDashboardRange(start:unknown,end:unknown) {
 const valid=(s:unknown):s is string=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
 if(!valid(start)||!valid(end))return null;
 const days=(Date.parse(end)-Date.parse(start))/86400000;
 return days>=0&&days<366?{start,end}:null;
}
export function registerAiDashboardRoutes(app:Express) {
 app.get('/api/automation/ai-dashboard',requireAuth,async(req:any,res:any)=>{
  res.set('Cache-Control','no-store');
  if(!Number.isSafeInteger(req.user?.storeId)||req.user.storeId<=0)return res.status(403).json({message:'Magasin requis.'});
  const range=aiDashboardRange(req.query.start,req.query.end);
  if(!range)return res.status(400).json({message:'Choisissez une période valide de 366 jours maximum.'});
  const source = req.query.source ?? 'all';
  if (typeof source !== 'string' || !['all', 'site', 'direct', 'other'].includes(source)) {
    return res.status(400).json({message:'Source de commande invalide.'});
  }
  try {const result=await pool.query(AI_DASHBOARD_SQL,[req.user.storeId,range.start,range.end,source]);res.json({...result.rows[0].dashboard,range,timeZone:'Africa/Casablanca'});}
  catch {res.status(500).json({message:'Impossible de charger les statistiques IA. Réessayez.'});}
 });
}
