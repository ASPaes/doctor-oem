// ============================================================================
// oem-carga — a carga do OEM disparada e acompanhada de fora (DEM-0665).
//
// Até aqui, ativar uma empresa nova exigia abrir o DoctorOEM só para apertar
// "Carga inicial" (empresas.tsx). As credenciais já vinham do DoctorSaaS desde
// a DEM-0516; o que faltava era este botão e o andamento dele.
//
// Autentica por CHAVE DE INTEGRAÇÃO (x-api-key), como a oem-exportar: a chave
// carrega o tenant, e não existe parâmetro de tenant no corpo.
//
// NÃO há motor novo aqui. Quem carrega é a oem-sync-passo, a mesma do cron:
//   acao "iniciar" — invoca UM passo dela com origem manual (que pula o
//                    intervalo entre cargas). Ela cria o run e começa a listar;
//                    o cron de 3 em 3 min continua o mesmo run até o fim.
//   acao "status"  — lê o run mais recente, a fila dele e as últimas cargas.
//
// Por que esperar o primeiro passo em vez de só criar o run: credencial
// recusada aparece no PRIMEIRO passo (token ou listagem página 1). Esperando
// por ele, quem apertou o botão sabe na hora se a carga começou ou não, em vez
// de descobrir 3 minutos depois.
// ============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (corpo: unknown, status = 200) => Response.json(corpo, { status, headers: cors });

const CAMPOS_RUN =
  "id, origem, fase, total_registros, enfileirados, processados, inseridos, atualizados, " +
  "falhas, erro, iniciado_em, atualizado_em, finalizado_em";

async function contarFila(db: SupabaseClient, runId: string, status: string): Promise<number> {
  const { count } = await db.from("oem_sync_fila")
    .select("id", { count: "exact", head: true })
    .eq("run_id", runId).eq("status", status);
  return count ?? 0;
}

async function lerStatus(db: SupabaseClient, tenantId: string) {
  const { data: runs, error } = await db.from("oem_sync_runs")
    .select(CAMPOS_RUN).eq("tenant_id", tenantId)
    .order("iniciado_em", { ascending: false }).limit(8);
  if (error) throw new Error(`oem_sync_runs: ${error.message}`);

  const atual = (runs ?? [])[0] as Record<string, any> | undefined;
  let fila: { pendente: number; ok: number; erro: number } | null = null;
  let errosFila: { filial: string; erro: string }[] = [];
  if (atual) {
    const [pendente, ok, erro] = await Promise.all([
      contarFila(db, atual.id, "pendente"),
      contarFila(db, atual.id, "ok"),
      contarFila(db, atual.id, "erro"),
    ]);
    fila = { pendente, ok, erro };
    if (erro > 0) {
      const { data } = await db.from("oem_sync_fila")
        .select("filial_codigo, erro").eq("run_id", atual.id).eq("status", "erro").limit(20);
      errosFila = (data ?? []).map((r: any) => ({
        filial: String(r.filial_codigo ?? ""), erro: String(r.erro ?? "").slice(0, 300),
      }));
    }
  }

  const { data: cfg } = await db.from("oem_sync_config")
    .select("ativo, intervalo_horas").eq("tenant_id", tenantId).maybeSingle();
  const { count: filiais } = await db.from("clientes_oem")
    .select("id", { count: "exact", head: true }).eq("tenant_id", tenantId);

  return {
    atual: atual ?? null,
    fila,
    errosFila,
    historico: runs ?? [],
    filiaisNoDoctorOem: filiais ?? 0,
    sincronizacao: {
      // Sem linha de config, o cron trata como ligado e de 24 em 24h.
      ativa: cfg?.ativo !== false,
      intervaloHoras: Number(cfg?.intervalo_horas ?? 24),
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ ok: false, mensagem: "Use POST." }, 405);

  try {
    const chave = req.headers.get("x-api-key")
      ?? (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!chave) return json({ ok: false, mensagem: "Informe a chave em x-api-key." }, 401);

    const db = createClient(
      Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false } },
    );

    const { data: registro } = await db.from("oem_api_chaves")
      .select("id, tenant_id, ativa, revogada_em")
      .eq("token_hash", await sha256Hex(chave)).maybeSingle();
    if (!registro || !registro.ativa || registro.revogada_em) {
      return json({ ok: false, mensagem: "Chave inválida." }, 401);
    }
    const tenantId = String(registro.tenant_id);
    db.from("oem_api_chaves").update({ ultimo_uso_em: new Date().toISOString() })
      .eq("id", registro.id).then(({ error }) => {
        if (error) console.error("[oem-carga] ultimo_uso_em:", error.message);
      });

    const corpo = await req.json().catch(() => ({})) as Record<string, unknown>;
    const acao = corpo.acao === "iniciar" ? "iniciar" : "status";

    if (acao === "status") {
      return json({ ok: true, ...(await lerStatus(db, tenantId)) });
    }

    // ------------------------------------------------------------- iniciar
    // Já tem carga viva: não abre outra, devolve a que está andando.
    const { data: viva } = await db.from("oem_sync_runs").select("id")
      .eq("tenant_id", tenantId).in("fase", ["listando", "detalhando"]).limit(1).maybeSingle();
    if (viva) {
      return json({ ok: true, jaRodando: true, ...(await lerStatus(db, tenantId)) });
    }

    // Os mesmos filtros que a oem-sync-passo aplica. Conferidos aqui para dizer
    // o motivo: lá, empresa filtrada some da resposta sem explicação.
    const { data: tenant } = await db.from("tenants").select("ativo").eq("id", tenantId).maybeSingle();
    if (tenant?.ativo === false) {
      return json({ ok: false, etapa: "empresa", mensagem: "A empresa está inativa no DoctorOEM." });
    }
    const { data: cfg } = await db.from("oem_sync_config").select("ativo").eq("tenant_id", tenantId).maybeSingle();
    if (cfg?.ativo === false) {
      return json({ ok: false, etapa: "config", mensagem: "A sincronização desta empresa está desligada no DoctorOEM." });
    }
    const { data: sets } = await db.from("tenant_oem_settings")
      .select("oem_api_username, oem_client_id, vault_secret_id").eq("tenant_id", tenantId).maybeSingle();
    if (!sets?.oem_api_username || !sets?.oem_client_id || !sets?.vault_secret_id) {
      return json({
        ok: false, etapa: "credenciais",
        mensagem: "Credenciais do PDV Legal incompletas. Preencha em Conexão › Atualizar credenciais.",
      });
    }

    const quem = typeof corpo.quem === "string" ? corpo.quem.trim().slice(0, 60) : "";
    const origem = quem ? `doctorsaas · ${quem}` : "doctorsaas";

    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/oem-sync-passo`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tenantId, origem, passos: 1 }),
    });
    const r = await resp.json().catch(() => null) as Record<string, any> | null;
    const passo = (r?.resultados ?? [])[0] as Record<string, any> | undefined;

    if (!resp.ok || !r?.ok) {
      return json({ ok: false, etapa: "motor", mensagem: r?.mensagem ?? `oem-sync-passo HTTP ${resp.status}.` });
    }
    if (!passo) {
      return json({ ok: false, etapa: "motor", mensagem: "A carga não foi aceita pelo motor do DoctorOEM." });
    }
    if (passo.fase === "erro" || passo.status === "erro") {
      return json({
        ok: false, etapa: "oem",
        mensagem: String(passo.mensagem ?? "O OEM recusou a carga."),
        ...(await lerStatus(db, tenantId)),
      });
    }
    return json({ ok: true, iniciada: true, ...(await lerStatus(db, tenantId)) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[oem-carga] falhou:", msg);
    return json({ ok: false, mensagem: msg }, 500);
  }
});
