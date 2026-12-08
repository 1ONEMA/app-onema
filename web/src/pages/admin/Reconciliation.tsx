import { useState } from 'react';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime, money } from '../../lib/format';
import { Alert, Badge, Button, Empty, ErrorState, Field, Loading } from '../../ui/ui';

type Kind = 'PAGAMENTOS' | 'REPASSES' | 'NOTAS';
const STATUS: Record<Kind, [string, string][]> = {
  PAGAMENTOS: [['PENDING_PAYMENT', 'Aguardando pagamento'], ['PAID', 'Pago'], ['FAILED', 'Não pago / cancelado'], ['REFUNDED', 'Estornado']],
  REPASSES: [['A_LIQUIDAR', 'Aguardando validação'], ['VALIDADO', 'Validado'], ['PROGRAMADO', 'Programado'], ['ENVIADO', 'Enviado'], ['CONFIRMADO', 'Confirmado'],
    ['FALHA', 'Falha'], ['SALDO_INSUFICIENTE', 'Saldo insuficiente'], ['ENVIO_INCERTO', 'Em verificação'], ['BLOQUEADO', 'Bloqueado']],
  NOTAS: [['AGENDADA', 'Agendada'], ['SINCRONIZADA', 'Sincronizada'], ['AUTORIZADA', 'Autorizada'], ['ERRO', 'Erro'], ['ENVIO_INCERTO', 'Envio incerto'], ['CANCELADA', 'Cancelada']],
};
const br = (d?: string | null) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '—');

/**
 * Painel RT › Conciliação (ONEMA-INT-001 doc. 09): pagamentos, repasses e notas com estados separados,
 * filtros, exportação CSV, reprocessamento autorizado e alertas de saldo, prazo e erro.
 */
export function ReconciliationPanel({ canAct, isAdm }: { canAct: boolean; isAdm: boolean }) {
  const [f, setF] = useState({ kind: 'PAGAMENTOS' as Kind, status: '', from: '', to: '', q: '' });
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString();
  const { data, error, loading, reload } = useApi<any>(`/api/admin/finance/reconciliation?${qs}`);
  const cfg = useApi<any>('/api/admin/fiscal/config');
  const act = useSubmit<any>();
  const [msg, setMsg] = useState<string | null>(null);
  async function go(url: string, body: unknown, done: string, method = 'POST') {
    setMsg(null);
    const r = await act.run(method, url, body);
    if (r) { setMsg(r.status ? `${done} Situação: ${r.status}.` : done); reload(); cfg.reload(); }
  }
  const ask = (q: string) => { const v = window.prompt(q); return v && v.trim().length >= 5 ? v.trim() : null; };
  const c = cfg.data;

  return (
    <section className="surface">
      {c && (
        <div className="small muted">
          NFS-e automática: <strong>{c.enabled ? 'ligada' : 'desligada (NFSE_ENABLED)'}</strong> · gatilho: <strong>{c.trigger}</strong> · repasses: <strong>{c.transfersMode === 'ASAAS' ? 'Pix pelo Asaas' : 'manual'}</strong>.
          {isAdm && <> <Button className="sm secondary" busy={act.busy} onClick={() => {
            const t = window.prompt(`Gatilho de emissão (${c.triggers.join(', ')}):`, c.trigger); if (!t) return;
            const n = ask('Regra contábil aprovada (quem aprovou e quando):'); if (n) go('/api/admin/fiscal/trigger', { trigger: t.trim().toUpperCase(), note: n }, 'Gatilho atualizado.', 'PUT');
          }}>Alterar gatilho</Button></>}
          <details><summary>Perfis fiscais e associação CAT</summary>
            <ul className="small">{c.profiles.map((p: any) => <li key={p.id}>{p.name} v{p.version}: tributação {p.nationalCode} · código {p.informedCode} · NBS {p.nbs} · ISS {p.issRate}%{p.asaasDefault ? ' · padrão Asaas' : ''}</li>)}</ul>
            <ul className="small">{c.mappings.map((m: any) => <li key={m.id}>v{m.version} · {m.prefix}: {m.blocked ? 'bloqueado' : m.profile} — {m.note}</li>)}</ul>
            <p className="small">{c.note}</p>
          </details>
        </div>
      )}

      {data?.alerts?.length > 0 && (
        <div className="mt"><h3>Alertas ({data.alerts.length})</h3>
          <ul className="list">{data.alerts.map((a: any, i: number) => (
            <li key={i} className="small"><Badge tone={a.severity === 'alta' ? 'red' : 'orange'}>{a.kind}</Badge> {a.message}</li>
          ))}</ul>
        </div>
      )}

      <div className="form-grid mt">
        <Field label="Registro"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind, status: '' })}>
          <option value="PAGAMENTOS">Pedidos e cobranças</option><option value="REPASSES">Repasses</option><option value="NOTAS">Notas fiscais</option></select></Field>
        <Field label="Situação"><select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="">Todas</option>
          {STATUS[f.kind].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="De"><input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
        <Field label="Até"><input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <Field label="Buscar (CAT, pedido, ID Asaas)"><input type="search" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} /></Field>
      </div>
      <div className="row">
        <a className="btn sm secondary" href={`/api/admin/finance/reconciliation.csv?${qs}`} download>Exportar CSV</a>
        {canAct && <Button className="sm secondary" busy={act.busy} onClick={() => go('/api/admin/finance/reconcile', {}, 'Conciliação executada.')}>Conciliar agora</Button>}
      </div>
      <Alert error={act.error ?? error} success={msg} />
      {loading && !data ? <Loading /> : error ? <ErrorState error={error} onRetry={reload} /> : !data.rows.length ? <Empty title="Nada encontrado com estes filtros." /> : (
        <ul className="list">{data.rows.map((r: any) => (
          <li key={r.id} className="small">
            {f.kind === 'PAGAMENTOS' && <>
              <div className="row between"><strong>{r.pedido} · {r.cat} — {r.servico}</strong><Badge tone={r.status === 'PAID' ? '' : r.status === 'PENDING_PAYMENT' ? 'orange' : 'red'}>{r.statusLabel}</Badge></div>
              <div className="muted">{r.beneficiario} · base {money(r.precoBaseCents)} · desconto {money(r.descontoCents)} · total {money(r.totalCents)}
                {r.tarifaRealCents != null && <> · tarifa {money(r.tarifaRealCents)} · líquido {money(r.liquidoCents)}</>} · repasse {money(r.repasseCents)}
                {r.saldoCents != null && <> · saldo {money(r.saldoCents)}</>} · {r.provedor}{r.idAsaas ? ` ${r.idAsaas}` : ''} · NF: {r.notaFiscal}{r.contestado ? ' · CONTESTADO' : ''}</div>
              {canAct && r.status === 'PAID' && r.notaFiscal === 'Sem nota' && c?.enabled && <Button className="sm secondary" busy={act.busy} onClick={() => go(`/api/admin/fiscal/orders/${r.id}/invoice`, {}, 'NFS-e solicitada.')}>Emitir NFS-e</Button>}
            </>}
            {f.kind === 'REPASSES' && <>
              <div className="row between"><strong>{r.repasse} · {r.atendimento} · {r.especialista ?? '—'}</strong><Badge tone={r.status === 'CONFIRMADO' ? '' : ['FALHA', 'SALDO_INSUFICIENTE', 'BLOQUEADO'].includes(r.status) ? 'red' : 'blue'}>{r.statusLabel}</Badge></div>
              <div className="muted">Pedido {r.pedido} · {r.cat} · {money(r.repasseCents)} · D0 {br(r.d0)} · previsão {br(r.previsao)} · limite {br(r.limite)}{r.previsaoRevisada && ` · revisada ${br(r.previsaoRevisada)}`}
                {r.idTransferencia && ` · transferência ${r.idTransferencia}`}{r.confirmadoEm && ` · pago ${dateTime(r.confirmadoEm)}`}{r.falha && ` · ${r.falha}`}
                {r.comprovante && <> · <a href={r.comprovante} target="_blank" rel="noopener noreferrer">comprovante</a></>}</div>
            </>}
            {f.kind === 'NOTAS' && <>
              <div className="row between"><strong>{r.numero ? `NFS-e nº ${r.numero}` : 'NFS-e'} · {r.cat} — {r.servico}</strong><Badge tone={r.status === 'AUTORIZADA' ? '' : r.status === 'ERRO' ? 'red' : 'orange'}>{r.statusLabel}</Badge></div>
              <div className="muted">Pedido {r.pedido} · {r.beneficiario} · {money(r.valorFiscalCents)} · competência {br(r.competencia)} · {r.perfilFiscal} (associação v{r.associacaoVersao}){r.idAsaas && ` · ${r.idAsaas}`}{r.erro && ` · ${r.erro}`}</div>
              {r.revisao && <div className="caution">Revisar: {r.revisao}</div>}
              {canAct && <div className="row">
                {r.status === 'ERRO' && <Button className="sm secondary" busy={act.busy} onClick={() => go(`/api/admin/fiscal/invoices/${r.id}/reprocess`, {}, 'Reprocessamento solicitado.')}>Reprocessar</Button>}
                {r.revisao && <Button className="sm secondary" busy={act.busy} onClick={() => { const n = ask('Como a revisão foi tratada?'); if (n) go(`/api/admin/fiscal/invoices/${r.id}/review-done`, { note: n }, 'Revisão registrada.'); }}>Revisão concluída</Button>}
              </div>}
            </>}
          </li>
        ))}</ul>
      )}
      {data?.lastRun && <p className="small muted">Última conciliação automática: {dateTime(data.lastRun)}.</p>}
    </section>
  );
}
