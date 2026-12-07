import type { Express } from 'express';
import { requireAuth, requireAdmin } from './auth';
import { pool } from './db';
import { getMetaConnection, metaTemplateSetup } from './meta-whatsapp-service';
import { metaAiAllowed, metaConnectionHealth } from './meta-whatsapp-core';
import { withMetaSender } from './meta-sender-context';

export function registerMetaNumberRoutes(app: Express, sameOrigin: any) {
  const safe=(fn:(req:any,res:any)=>Promise<any>)=>async(req:any,res:any)=>{
    res.set('Cache-Control','no-store');
    try { await fn(req,res); } catch { res.status(400).json({message:'Configuration des numéros impossible. Actualisez et réessayez.'}); }
  };
  app.get('/api/automation/meta/numbers',requireAuth,safe(async(req,res)=>{
    const store=req.user.storeId;
    const numbers=(await pool.query(`SELECT phone_number_id,display_phone,active,is_default,voice_replies,ai_enabled,
      token_valid,token_checked_at,token_expires_at,data_access_expires_at,template_status,template_checked_at,template_error
      FROM meta_whatsapp_connections WHERE store_id=$1 ORDER BY is_default DESC,created_at,phone_number_id`,[store])).rows;
    const mappings=(await pool.query(`SELECT magasin_id,phone_number_id FROM meta_whatsapp_magasin_senders WHERE store_id=$1`,[store])).rows;
    const magasins=(await pool.query(`SELECT id,name FROM stores WHERE id=$1 OR owner_id=(SELECT owner_id FROM stores WHERE id=$1) ORDER BY id`,[store])).rows;
    res.json({numbers:numbers.map(c=>({phoneNumberId:c.phone_number_id,displayPhone:c.display_phone,active:c.active,isDefault:c.is_default,
      aiEnabled:metaAiAllowed(c),voiceReplies:c.voice_replies,connectionHealth:metaConnectionHealth(c),template:metaTemplateSetup(c)})),mappings,magasins});
  }));
  app.post('/api/automation/meta/numbers/default',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
    const store=req.user.storeId,phoneId=String(req.body?.phoneNumberId || '');
    if(!/^\d{5,25}$/.test(phoneId))return res.status(400).json({message:'Numéro invalide.'});
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1,$2)',[72391,store]);
      const own=(await client.query('SELECT 1 FROM meta_whatsapp_connections WHERE store_id=$1 AND phone_number_id=$2 AND active=true FOR UPDATE',[store,phoneId])).rowCount;
      if(!own)throw Error('invalid_sender');
      await client.query('UPDATE meta_whatsapp_connections SET is_default=false WHERE store_id=$1 AND is_default=true',[store]);
      await client.query('UPDATE meta_whatsapp_connections SET is_default=true,updated_at=now() WHERE store_id=$1 AND phone_number_id=$2',[store,phoneId]);
      await client.query('COMMIT');res.json({ok:true});
    } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
  }));
  app.post('/api/automation/meta/numbers/ai',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
    const { phoneNumberId, enabled } = req.body || {};
    if (typeof phoneNumberId !== 'string' || !/^\d{5,25}$/.test(phoneNumberId) || typeof enabled !== 'boolean') {
      return res.status(400).json({message:'Choisissez un numéro et une autorisation valides.'});
    }
    const updated = await pool.query(`UPDATE meta_whatsapp_connections SET ai_enabled=$1,updated_at=now()
      WHERE store_id=$2 AND phone_number_id=$3 AND active=true RETURNING phone_number_id`,
      [enabled,req.user.storeId,phoneNumberId]);
    if (!updated.rowCount) return res.status(404).json({message:'Numéro WhatsApp actif introuvable.'});
    res.json({aiEnabled:enabled});
  }));
  app.post('/api/automation/meta/numbers/magasin',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
    const store=req.user.storeId,magasin=Number(req.body?.magasinId),phoneId=req.body?.phoneNumberId;
    if(!Number.isSafeInteger(magasin)||magasin<=0 || (phoneId!==null && (typeof phoneId!=='string'||!/^\d{5,25}$/.test(phoneId))))return res.status(400).json({message:'Choisissez un magasin et un numéro valides.'});
    const own=(await pool.query(`SELECT 1 FROM stores WHERE id=$2 AND (id=$1 OR owner_id=(SELECT owner_id FROM stores WHERE id=$1))`,[store,magasin])).rowCount;
    if(!own)return res.status(404).json({message:'Magasin introuvable.'});
    if(phoneId===null)await pool.query('DELETE FROM meta_whatsapp_magasin_senders WHERE store_id=$1 AND magasin_id=$2',[store,magasin]);
    else {
      const c=await getMetaConnection(store,phoneId);if(!c?.active)return res.status(400).json({message:'Reconnectez ce numéro avant de l’affecter.'});
      await pool.query(`INSERT INTO meta_whatsapp_magasin_senders(store_id,magasin_id,phone_number_id) VALUES($1,$2,$3)
        ON CONFLICT(store_id,magasin_id) DO UPDATE SET phone_number_id=excluded.phone_number_id`,[store,magasin,phoneId]);
    }
    res.json({ok:true});
  }));

  // Every downstream handler (including audio and manual replies) inherits a
  // validated tenant + sender, not a mutable process-wide selected number.
  app.use('/api/automation/meta',requireAuth,async(req:any,res:any,next:any)=>{
    if(/^\/(?:numbers(?:\/|$)|signup\/|pilot-connect$|use-green$)/.test(req.path))return next();
    try {
      const selected=req.query.senderId ?? req.body?.senderId;
      if(selected!==undefined && (typeof selected!=='string'||!/^\d{5,25}$/.test(selected)))return res.status(400).json({message:'Numéro WhatsApp invalide.'});
      const c=await getMetaConnection(req.user.storeId,selected);
      if(c)return withMetaSender(req.user.storeId,c.phone_number_id,()=>next());
      return next();
    } catch {return res.status(404).json({message:'Numéro WhatsApp introuvable pour ce compte.'});}
  });
}
