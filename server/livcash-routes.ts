import type {Express} from 'express';
import {storage} from './storage';
import {syncLivcash} from './jobs/livcash-sync';
import {livcashCityOptions, parseLivcashCityNames} from './integrations/livcash-cities';
export function registerLivcashRoutes(app:Express) {
  app.post('/api/shipping/livcash/sync',async(req,res)=>{
    if(!req.isAuthenticated?.() || !req.user?.storeId)return res.sendStatus(401);
    try {return res.json(await syncLivcash(req.user.storeId));}
    catch {return res.status(502).json({message:'Synchronisation Livcash indisponible.'});}
  });
  app.post('/api/carriers/livcash/seed-cities/:accountId',async(req,res)=>{
    if(!req.isAuthenticated?.() || !req.user?.storeId)return res.sendStatus(401);
    try {
      const account=await storage.getCarrierAccount(Number(req.params.accountId));
      if(!account || account.storeId!==req.user.storeId || account.carrierName!=='livcash')return res.sendStatus(404);
      let cities: string[];
      try { cities = livcashCityOptions(parseLivcashCityNames(req.body?.cities ?? req.body)); }
      catch { return res.status(400).json({message:'Attendu : des noms de villes ou le JSON officiel Livcash.'}); }
      await storage.upsertCarrierCities(req.user.storeId,'livcash',account.id,cities);
      return res.json({inserted:cities.length,message:`${cities.length} villes importées.`});
    } catch {return res.status(500).json({message:'Import des villes Livcash impossible.'});}
  });
  // No documented webhook/signature: never accept unauthenticated status updates.
  app.post('/api/webhooks/carrier/:storeId/livcash',(_req,res)=>res.sendStatus(405));
}
