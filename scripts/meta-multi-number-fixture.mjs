import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const source=await readFile(new URL('../server/meta-multi-number-schema.ts',import.meta.url),'utf8');
const {META_MULTI_NUMBER_SCHEMA_SQL}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
export {META_MULTI_NUMBER_SCHEMA_SQL};
export async function migrateMetaFixture(pg){
 await pg.exec(`CREATE TABLE IF NOT EXISTS ai_conversations(id serial PRIMARY KEY,store_id int,customer_phone text);
 CREATE TABLE IF NOT EXISTS ai_logs(id serial PRIMARY KEY,store_id int);
 CREATE OR REPLACE FUNCTION pg_advisory_xact_lock(integer,integer) RETURNS void LANGUAGE sql AS 'SELECT';`);
 await pg.exec(META_MULTI_NUMBER_SCHEMA_SQL);
}
