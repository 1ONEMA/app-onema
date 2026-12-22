import { useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi } from '../../lib/hooks';
import { ClinicalReport, ReportHeader as Header, ReportWatermark as Watermark } from '../../ui/ClinicalReport';
import { dateTime } from '../../lib/format';

interface SharedReport {
  patient: string; patientName: string; sharedBy: string; recordId: string; careAt: string | null;
  label: string; serviceName: string; signedAt: string; specialist: string; coren: string | null;
  content: Record<string, string | undefined>; expiresAt: string;
}

/** Relatório de atendimento compartilhado pelo titular PRIME (link com validade, revogável). */
export function ReportPage() {
  const { token } = useParams();
  const { status } = useAuth();
  const { data, error, loading, reload } = useApi<SharedReport>(token ? `/api/public/reports/${encodeURIComponent(token)}` : null);
  useEffect(() => {
    document.title = 'Relatório de atendimento · ONEMA SAÚDE';
    const m = document.createElement('meta'); m.name = 'robots'; m.content = 'noindex, nofollow';
    document.head.appendChild(m);
    return () => { m.remove(); };
  }, []);

  const homolog = !!status && status.environment !== 'production';
  const shareLine = data ? `Compartilhado por Paciente ${data.sharedBy || data.patientName} pela Carteira Digital ONEMA` : '';
  const service = data ? [data.serviceName, data.label && data.label !== data.serviceName ? data.label : null].filter(Boolean).join(' — ') : '';

  return (
    <div className="rp-page">
      {homolog && (
        <div className="rp-env" role="note">Versão de homologação · dados e pagamentos simulados. Use apenas dados fictícios.</div>
      )}
      {data && <Watermark text={shareLine} />}
      <main className="rp-main" id="conteudo">
        {loading && !data ? (
          <article className="rp-doc"><Header linkHome /><p className="rp-muted" role="status" aria-live="polite">Carregando relatório…</p></article>
        ) : error ? (
          <article className="rp-doc rp-message" role="alert">
            <Header linkHome />
            {error.isNetwork ? (
              <>
                <h2>Sem conexão</h2>
                <p>Não foi possível carregar o relatório. Verifique a internet e tente novamente.</p>
                <button type="button" className="rp-btn" onClick={reload}>Tentar novamente</button>
              </>
            ) : error.status === 404 ? (
              <>
                <h2>Link indisponível</h2>
                <p>Este link expirou, foi revogado pelo paciente ou não existe. Peça um novo link ao paciente pela Carteira Digital ONEMA.</p>
              </>
            ) : (
              <>
                <h2>Não foi possível carregar</h2>
                <p>{error.message}</p>
                <button type="button" className="rp-btn" onClick={reload}>Tentar novamente</button>
              </>
            )}
            <p className="rp-notice">Documento informativo; não substitui avaliação médica.</p>
          </article>
        ) : data && (
          <table className="rp-print-frame">
            <tbody><tr><td>
              <ClinicalReport standalone patientName={data.patientName} recordId={data.recordId} careAt={data.careAt} service={service}
                infoLines={[shareLine, `Link válido até ${dateTime(data.expiresAt)}.`]} content={data.content}
                author={data.specialist} coren={data.coren} signedAt={data.signedAt}
                notice="Documento informativo; não substitui avaliação médica. Conteúdo registrado e assinado pelo profissional responsável pelo atendimento; o compartilhamento é feito pelo próprio paciente." />
            </td></tr></tbody>
            {/* Rodapé que se repete em cada página impressa (alternativa à numeração por @page). */}
            <tfoot className="rp-print-foot" aria-hidden="true">
              <tr><td>ONEMA SAÚDE · Relatório de atendimento · Registro {data.recordId}</td></tr>
            </tfoot>
          </table>
        )}
      </main>
    </div>
  );
}
