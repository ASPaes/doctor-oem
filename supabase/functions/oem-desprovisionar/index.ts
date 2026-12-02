// ============================================================================
// oem-desprovisionar — o DoctorSaaS solta uma unidade do OEM (o inverso da
// oem-provisionar).
//
// Caso que pediu isto (CTM, 02/12/2026): a conta foi conectada na unidade
// errada do DoctorSaaS. Apagar só a conta de lá não basta, porque a empresa
// daqui é achada pelo de-para (tenant DS, unidade). Reconectar na unidade certa
// criaria uma SEGUNDA empresa com as mesmas credenciais, e a antiga seguiria
// consultando o parceiro a cada 6h, com uma chave que ninguém mais usa.
//
// O que faz, para cada unidade pedida:
//   1. revoga a chave emitida para aquele de-para (e a chave apresentada em
//      x-api-key, se vier — é o caso da empresa adotada);
//   2. apaga o de-para;
//   3. desativa a empresa (tenants.ativo = false) quando ela fica sem de-para e
//      sem chave ativa. Desativar, não apagar: o espelho e as credenciais ficam,
//      e o oem-sync-passo para de consultar o parceiro por ela.
//
// IDEMPOTENTE: unidade sem de-para responde ok. Se o DoctorSaaS falhar depois
// desta chamada, repetir dá o mesmo resultado — por isso a chave é opcional
// (na segunda vez ela já está revogada).
//
// Só pelo segredo de PLATAFORMA (o mesmo da oem-provisionar).
// ============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, x-provisionamento-secret, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(corpo: Record<string, unknown>, status = 200) {
  return Response.json(corpo, { status, headers: cors });
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ ok: false, mensagem: "Use POST." }, 405);

  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  try {
    const segredo = req.headers.get("x-provisionamento-secret") ?? "";
    const { data: okSeg, error: errSeg } = await db.rpc("fn_provisionamento_segredo_ok", { p_segredo: segredo });
    if (errSeg || okSeg !== true) return json({ ok: false, mensagem: "Não autorizado." }, 401);

    const corpo = await req.json().catch(() => ({})) as Record<string, unknown>;
    const origemTenant = typeof corpo.origem_tenant_id === "string" ? corpo.origem_tenant_id.trim() : "";
    const unidades = (Array.isArray(corpo.origem_unidade_ids) ? corpo.origem_unidade_ids : [])
      .map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
    if (!/^[0-9a-f-]{36}$/i.test(origemTenant)) {
      return json({ ok: false, mensagem: "origem_tenant_id é obrigatório." }, 400);
    }

    const chavesRevogar = new Set<string>();
    const empresas = new Set<string>();

    // Chave apresentada: na empresa adotada ela foi criada à mão aqui e é a
    // única coisa que liga a empresa ao DoctorSaaS.
    const chaveEmpresa = req.headers.get("x-api-key") ?? "";
    if (chaveEmpresa) {
      const { data: reg } = await db.from("oem_api_chaves")
        .select("id, tenant_id").eq("token_hash", await sha256Hex(chaveEmpresa)).maybeSingle();
      if (reg) {
        chavesRevogar.add(String(reg.id));
        empresas.add(String(reg.tenant_id));
      }
    }

    let mapas: { id: string; tenant_id: string; chave_id: string | null }[] = [];
    if (unidades.length) {
      const { data, error } = await db.from("oem_provisionamento")
        .select("id, tenant_id, chave_id")
        .eq("origem", "doctorsaas").eq("origem_tenant_id", origemTenant).in("origem_unidade_id", unidades);
      if (error) throw new Error(`oem_provisionamento: ${error.message}`);
      mapas = (data ?? []) as typeof mapas;
    }
    for (const m of mapas) {
      if (m.chave_id) chavesRevogar.add(String(m.chave_id));
      empresas.add(String(m.tenant_id));
    }

    if (chavesRevogar.size) {
      const { error } = await db.from("oem_api_chaves")
        .update({ ativa: false, revogada_em: new Date().toISOString() })
        .in("id", [...chavesRevogar]).eq("ativa", true);
      if (error) throw new Error(`oem_api_chaves: ${error.message}`);
    }
    if (mapas.length) {
      const { error } = await db.from("oem_provisionamento").delete().in("id", mapas.map((m) => m.id));
      if (error) throw new Error(`oem_provisionamento: ${error.message}`);
    }

    // Só desativa a empresa que não serve mais a ninguém: outra unidade (ou
    // outra chave ativa) ainda lendo dela mantém o espelho de pé.
    const desativadas: string[] = [];
    for (const empresa of empresas) {
      const [{ count: restoMapa }, { count: restoChave }] = await Promise.all([
        db.from("oem_provisionamento").select("id", { count: "exact", head: true }).eq("tenant_id", empresa),
        db.from("oem_api_chaves").select("id", { count: "exact", head: true }).eq("tenant_id", empresa).eq("ativa", true),
      ]);
      if ((restoMapa ?? 0) === 0 && (restoChave ?? 0) === 0) {
        const { error } = await db.from("tenants").update({ ativo: false }).eq("id", empresa);
        if (error) throw new Error(`tenants: ${error.message}`);
        desativadas.push(empresa);
      }
    }

    return json({
      ok: true,
      de_para_removidos: mapas.length,
      chaves_revogadas: chavesRevogar.size,
      empresas_desativadas: desativadas.length,
    });
  } catch (e) {
    console.error("[oem-desprovisionar]", e);
    return json({ ok: false, mensagem: e instanceof Error ? e.message : String(e) }, 500);
  }
});
