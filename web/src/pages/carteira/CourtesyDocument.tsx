import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApi, useSubmit } from '../../lib/hooks';
import { date, money } from '../../lib/format';
import { Alert, Badge, Button, ErrorState, Loading } from '../../ui/ui';
import { IconDoc } from '../../ui/icons';
import './courtesy-document.css';

/** Uma NFS-e do titular: PDF/XML só pelo app (autorização por documento) e reenvio ao e-mail da conta. */
export function InvoiceItem({ d, resend, sent, onSent }: { d: any; resend: ReturnType<typeof useSubmit>; sent: boolean; onSent: (id: string) => void }) {
  return (
    <li>
      <div className="row between"><strong>NFS-e{d.number ? ` nº ${d.number}` : ''}</strong><Badge tone="">{d.statusLabel ?? d.status}</Badge></div>
      <div className="small muted">{d.service} · {money(d.valueCents)}{d.issuedAt ? ` · ${date(d.issuedAt)}` : ''}</div>
      {d.pdfUrl ? (
        <div className="small row">
          <a href={d.pdfUrl} target="_blank" rel="noopener">Visualizar · Baixar PDF</a>
          {d.xmlUrl ? <a href={d.xmlUrl} target="_blank" rel="noopener">XML</a> : null}
          <button type="button" className="linklike" disabled={resend.busy}
            onClick={async () => { const r = await resend.run('POST', `/api/wallet/fiscal-documents/${d.id}/resend`, {}); if (r) onSent(d.id); }}>Reenviar</button>
        </div>
      ) : <div className="small muted">Arquivo disponível após a autorização da prefeitura.</div>}
      {sent ? <div className="small">Enviado ao seu e-mail.</div> : null}
    </li>
  );
}

/**
 * Carteira Digital — "Minhas notas fiscais e comprovantes" (ONEMA-INT-001 v1.1, seção 08). Disponível a todos os titulares,
 * inclusive não PRIME. Lista as NFS-e de atendimentos e das mensalidades ONEMA PRIME e os comprovantes de cortesia.
 */
export function MyDocuments({ documents }: { documents: any[] }) {
  const fiscal = useApi<{ documents: any[] }>('/api/wallet/fiscal-documents');
  const resend = useSubmit();
  const [sent, setSent] = useState<string | null>(null);
  const invoices = fiscal.data?.documents ?? [];
  const empty = !documents.length && !invoices.length;
  return (
    <section className="surface">
      <h2><IconDoc /> Minhas notas fiscais e comprovantes</h2>
      {empty ? <p className="muted">Nenhum documento ainda. Notas fiscais e comprovantes de cortesia aparecem aqui após a conclusão e a validação do atendimento.</p> : (
        <ul className="list mt">
          {invoices.map((d) => <InvoiceItem key={d.id} d={d} resend={resend} sent={sent === d.id} onSent={setSent} />)}
          {documents.map((d) => (
            <li key={d.id}>
              <div className="row between"><strong>{d.number}</strong><Badge tone="">{d.status}</Badge></div>
              <div className="small muted">{d.title} · {d.service} · {money(d.valueCents)} · {date(d.issuedAt)}</div>
              <Link className="small" to={`/carteira/documentos/${d.id}`}>Visualizar · Baixar · Reenviar ›</Link>
            </li>
          ))}
        </ul>
      )}
      <Alert error={resend.error} />
    </section>
  );
}

/** Comprovante de Atendimento em Cortesia — reprodução do modelo oficial (Anexo A, página 12), em A4. */
export function DocumentPage() {
  const { id } = useParams();
  const { data, error, loading, reload } = useApi<any>(`/api/documents/${id}`);
  const resend = useSubmit<any>();
  const [msg, setMsg] = useState<string | null>(null);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const d = data.document;
  async function share() {
    const text = `Comprovante ${d.number} · ONEMA SAÚDE (documento não fiscal)`;
    try {
      if (navigator.share) { await navigator.share({ title: text, text, url: location.href }); return; }
      await navigator.clipboard.writeText(location.href); setMsg('Link copiado. Ele abre somente com acesso autorizado.');
    } catch { /* cancelado */ }
  }
  async function again() {
    const r = await resend.run('POST', `/api/documents/${d.id}/resend`, {});
    if (r) setMsg(r.message);
  }
  return (
    <>
      <div className="row between no-print doc-actions">
        <Link to="/carteira" className="linklike">‹ Carteira Digital</Link>
        <div className="row">
          <Button className="secondary sm" onClick={() => window.print()}>Baixar PDF</Button>
          <Button className="secondary sm" onClick={share}>Compartilhar</Button>
          {data.canResend && <Button className="secondary sm" busy={resend.busy} onClick={again}>Reenviar por e-mail</Button>}
        </div>
      </div>
      <div className="no-print">
        <Alert error={resend.error} success={msg} />
        <p className="small muted">Para salvar em PDF, use “Baixar PDF” e escolha “Salvar como PDF” na janela de impressão.</p>
      </div>
      {d.kind === 'COMPROVANTE_CORTESIA' && <CourtesyReceipt data={d.data} />}
    </>
  );
}

function CourtesyReceipt({ data: x }: { data: any }) {
  return (
    <article className="cort-doc" aria-label={`Comprovante ${x.number}`}>
      <header className="cort-head">
        <img src="/docs/wordmark-onema-saude.png" alt="ONEMA SAÚDE" className="cort-wordmark" />
        <img src="/icons/icon-192.png" alt="" className="cort-emblem" />
      </header>
      <div className="cort-rule" />
      <div className="cort-kicker">ONEMA VOUCHER / BENEFÍCIO INSTITUCIONAL</div>
      <h1 className="cort-title">Comprovante de Atendimento em Cortesia</h1>
      <p className="cort-meta">Nº {x.number} | Emissão: {date(x.issuedAt)}</p>
      <div className="cort-box">
        <strong>Atendimento realizado</strong>
        <p>Este atendimento foi concedido integralmente como cortesia pela ONEMA SAÚDE, sem cobrança ao beneficiário.</p>
      </div>
      <div className="cort-field"><span>BENEFICIÁRIO</span><strong>{x.beneficiary}</strong></div>
      <div className="cort-field"><span>SERVIÇO REALIZADO</span><strong>{x.service}</strong>
        <small>Data: {date(x.serviceDate)} | Protocolo: {x.protocol}</small></div>
      <div className="cort-values">
        <div><span>Valor do atendimento</span><strong>{money(x.baseCents)}</strong></div>
        <div><span>Cortesia ONEMA</span><strong>{x.courtesyPercent}%</strong></div>
        <div><span>Benefício concedido</span><strong>{money(x.benefitCents)}</strong></div>
        <div className="cort-total"><span>Valor cobrado<small>Nenhum pagamento realizado</small></span><strong>{money(x.chargedCents)}</strong></div>
      </div>
      <p className="cort-thanks"><strong>Cuidar de você é o nosso propósito.</strong><br />Agradecemos a confiança na ONEMA SAÚDE.</p>
      <div className="cort-rule teal" />
      <footer className="cort-foot">
        {x.company.name}<br />CNPJ: {x.company.cnpj} | {x.company.site}<br />{x.company.disclaimer}
      </footer>
    </article>
  );
}
