import type {Express} from 'express';
import {requireAuth} from './auth';
import {pool} from './db';

export const AI_DASHBOARD_SQL=`WITH orders_ai AS (
 SELECT o.id,o.order_number,o.customer_name,o.customer_city,o.source,o.status,o.total_price,
 min(c.created_at AT TIME ZONE 'UTC') AS started,
 min(c.confirmed_at AT TIME ZONE 'UTC') AS confirmed,
 ((array_agg(c.needs_attention ORDER BY c.id DESC))[1]=1 OR (array_agg(c.is_manual ORDER BY c.id DESC))[1]=1 OR (array_agg(c.status ORDER BY c.id DESC))[1]='manual') AS attention,
 (array_agg(c.status ORDER BY c.id DESC))[1] IN ('send_failed','failed') AS failed,
 ((array_agg(c.status ORDER BY c.id DESC))[1] IN ('cancelled','canceled') OR o.status IN ('annulé','annulé fake','annulé client')) AS cancelled,
 bool_or(c.confirmed_at IS NOT NULL) OR EXISTS(SELECT 1 FROM ai_logs l WHERE l.store_id=$1 AND l.order_id=o.id AND l.role='assistant') AS processed
 FROM ai_conversations c JOIN orders o ON o.id=c.order_id AND o.store_id=$1
 WHERE c.store_id=$1 GROUP BY o.id,o.order_number,o.customer_name,o.customer_city,o.source,o.status,o.total_price
), cohort AS (
 SELECT * FROM orders_ai WHERE started>=($2::date::timestamp AT TIME ZONE 'Africa/Casablanca')
 AND started<((($3::date+1)::timestamp) AT TIME ZONE 'Africa/Casablanca')
), totals AS (
 SELECT count(*)::int AS registered,count(*) FILTER(WHERE processed)::int AS processed,
 count(*) FILTER(WHERE confirmed IS NOT NULL)::int AS confirmed,
 count(*) FILTER(WHERE attention)::int AS attention,count(*) FILTER(WHERE failed)::int AS failed,
 count(*) FILTER(WHERE cancelled)::int AS cancelled,
 count(*) FILTER(WHERE processed AND confirmed IS NULL AND NOT coalesce(attention,false) AND NOT coalesce(failed,false) AND NOT coalesce(cancelled,false))::int AS ongoing,
 round(100.0*count(*) FILTER(WHERE confirmed IS NOT NULL)/nullif(count(*) FILTER(WHERE processed),0),1) AS rate,
 round(avg(extract(epoch FROM confirmed-started)/60) FILTER(WHERE confirmed>=started),1) AS "averageMinutes"
 FROM cohort
), days AS (
 SELECT day::date AS date FROM generate_series($2::date,$3::date,interval '1 day') day
), daily AS (
 SELECT to_char(d.date,'YYYY-MM-DD') AS date,count(c.id) FILTER(WHERE c.processed)::int AS processed,
 count(c.id) FILTER(WHERE c.confirmed IS NOT NULL)::int AS confirmed
 FROM days d LEFT JOIN cohort c ON (c.started AT TIME ZONE 'Africa/Casablanca')::date=d.date GROUP BY d.date ORDER BY d.date
), sources AS (
 SELECT coalesce(nullif(source,''),'Autre') AS name,count(*) FILTER(WHERE processed)::int AS processed,
 count(*) FILTER(WHERE confirmed IS NOT NULL)::int AS confirmed FROM cohort GROUP BY source ORDER BY processed DESC
), products_summary AS (
 SELECT coalesce(p.name,nullif(i.raw_product_name,''),'Produit non lié') AS name,
 count(DISTINCT c.id) FILTER(WHERE c.processed)::int AS processed,
 count(DISTINCT c.id) FILTER(WHERE c.confirmed IS NOT NULL)::int AS confirmed
 FROM cohort c JOIN order_items i ON i.order_id=c.id LEFT JOIN products p ON p.id=i.product_id AND p.store_id=$1
 GROUP BY coalesce(p.name,nullif(i.raw_product_name,''),'Produit non lié') ORDER BY processed DESC,name LIMIT 10
), recent AS (
 SELECT id,order_number AS "orderNumber",customer_name AS name,customer_city AS city,source,status,started,
 confirmed IS NOT NULL AS "confirmedByAi",attention,failed,cancelled,processed
 FROM cohort ORDER BY started DESC,id DESC LIMIT 20
)
SELECT json_build_object('summary',(SELECT row_to_json(t) FROM totals t),
 'daily',coalesce((SELECT json_agg(d) FROM daily d),'[]'::json),
 'sources',coalesce((SELECT json_agg(s) FROM sources s),'[]'::json),
 'products',coalesce((SELECT json_agg(p) FROM products_summary p),'[]'::json),
 'recent',coalesce((SELECT json_agg(r) FROM recent r),'[]'::json)) AS dashboard`;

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
  try {const result=await pool.query(AI_DASHBOARD_SQL,[req.user.storeId,range.start,range.end]);res.json({...result.rows[0].dashboard,range,timeZone:'Africa/Casablanca'});}
  catch {res.status(500).json({message:'Impossible de charger les statistiques IA. Réessayez.'});}
 });
}
