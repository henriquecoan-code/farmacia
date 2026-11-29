// Pergunta ao banco o que sincronizar agora (decidir_sync, migration 0011): o botão "Sincronizar" do
// painel ou os horários da aba Configurações. Imprime "<modo> <origem>" (ex.: "estoque agendado") ou nada.
// Usado por: run-sync-erp.ps1 -Automatico (tarefa "Sync automatico", a cada 2 minutos).
import pg from 'pg';
import { readFileSync } from 'node:fs';

const { SUPABASE_DB_URL, SUPABASE_DB_CA } = process.env;
if (!SUPABASE_DB_URL) { console.error('[sync-decidir] Defina SUPABASE_DB_URL.'); process.exit(1); }

const db = new pg.Client({
  connectionString: SUPABASE_DB_URL,
  ssl: SUPABASE_DB_CA ? { ca: readFileSync(SUPABASE_DB_CA, 'utf8'), rejectUnauthorized: true } : { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
});
try {
  await db.connect();
  const { rows: [{ r }] } = await db.query('select public.decidir_sync() as r');
  if (r?.modo) console.log(`${r.modo} ${r.origem}`);
} catch (e) {
  console.error('[sync-decidir] Falhou:', e?.message || e);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
