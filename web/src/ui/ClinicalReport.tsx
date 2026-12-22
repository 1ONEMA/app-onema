import { Link } from 'react-router-dom';
import { dateTime } from '../lib/format';
import '../pages/public/report-page.css';

/** Seções da evolução de enfermagem (ordem do registro). */
export const REPORT_SECTIONS = [
  ['relato', 'Relato'], ['sinaisVitais', 'Sinais vitais'], ['avaliacao', 'Avaliação de enfermagem'], ['procedimentos', 'Procedimentos realizados'],
  ['orientacoes', 'Orientações'], ['plano', 'Plano e próximos passos'], ['observacoes', 'Observações'],
] as const;
/** Registro de telenfermagem: as mesmas seções e os campos próprios do atendimento remoto. */
export const TELE_REPORT_SECTIONS = [...REPORT_SECTIONS, ['origemDados', 'Origem dos dados'], ['limitacoes', 'Limitações da avaliação remota']] as const;

export const recordCode = (id: string) => String(id).replace(/-/g, '').slice(0, 8).toUpperCase();

const LOGO = '/icons/logo-onema-saude.png';

/**
 * Marca d'água diagonal repetida. `local`: dentro do documento (telas do app); sem `local`: camada fixa da página
 * (link compartilhado), que se repete em cada página impressa. Nunca intercepta cliques nem seleção.
 */
export function ReportWatermark({ text, local = false }: { text: string; local?: boolean }) {
  // Nomes longos: fonte menor para a frase caber na faixa diagonal.
  const size = text.length > 90 ? 11 : text.length > 75 ? 13 : text.length > 60 ? 15 : 17;
  const rows = Array.from({ length: local ? 24 : 16 });
  return (
    <div className={`rp-watermark${local ? ' rp-watermark-local' : ''}`} aria-hidden="true" style={{ ['--rp-wm-size' as any]: `${size}px` }}>
      <div className="rp-watermark-grid">
        {rows.map((_, i) => (
          <div key={i} className="rp-watermark-row">
            <span>{text}</span><span>{text}</span><span>{text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ReportHeader({ linkHome = false }: { linkHome?: boolean }) {
  const logo = <img src={LOGO} alt="ONEMA SAÚDE" className="rp-logo" />;
  return (
    <header className="rp-header">
      {linkHome ? <Link to="/" className="rp-logo-link" aria-label="ONEMA SAÚDE — página inicial">{logo}</Link> : <span className="rp-logo-link">{logo}</span>}
      <div className="rp-title">
        {linkHome ? <h1 className="rp-title-main">RELATÓRIO DE ATENDIMENTO</h1> : <p className="rp-title-main">RELATÓRIO DE ATENDIMENTO</p>}
        <p>Carteira Digital ONEMA</p>
      </div>
    </header>
  );
}

export interface ClinicalReportProps {
  patientName?: string | null;
  recordId?: string | null;
  careAt?: string | null;
  service?: string | null;
  /** Linhas de compartilhamento/identificação abaixo dos dados (ex.: "Compartilhado por…", validade do link). */
  infoLines?: (string | null | undefined)[];
  sections?: readonly (readonly [string, string])[];
  content: Record<string, unknown>;
  /** Autor como na fonte: nome, COREN-UF (quando houver) e data/hora da assinatura. */
  author: string;
  coren?: string | null;
  signedAt?: string | null;
  /** Texto da marca d'água; nas telas do app ela fica dentro do documento. */
  watermark?: string | null;
  /** Documento na página própria (link compartilhado): marca d'água da página e logo com link. */
  standalone?: boolean;
  notice?: string;
  /** Rótulo opcional acima das seções (ex.: "Adendo v2"). */
  subtitle?: string | null;
}

/** Relatório de atendimento no formato institucional ONEMA (mesmo padrão em todas as telas e no link compartilhado). */
export function ClinicalReport(p: ClinicalReportProps) {
  const sections = p.sections ?? REPORT_SECTIONS;
  const lines = (p.infoLines ?? []).filter(Boolean) as string[];
  return (
    <article className={`rp-doc${p.standalone ? '' : ' rp-embed'}`}>
      {!p.standalone && p.watermark && <ReportWatermark text={p.watermark} local />}
      <div className="rp-doc-inner">
        <ReportHeader linkHome={p.standalone} />
        <section className="rp-ident" aria-label="Identificação">
          {(p.patientName || p.recordId) && (
            <div className="rp-ident-row">
              {p.patientName && <span><b>Paciente:</b> {p.patientName}</span>}
              {p.recordId && <span><b>Registro:</b> {p.recordId}</span>}
            </div>
          )}
          {(p.careAt || p.service) && (
            <div className="rp-ident-row">
              {p.careAt && <span><b>Atendimento:</b> {dateTime(p.careAt)}</span>}
              {p.service && <span><b>Serviço:</b> {p.service}</span>}
            </div>
          )}
          {lines.map((l, i) => <p key={i} className="rp-share">{l}</p>)}
        </section>
        {p.subtitle && <p className="rp-subtitle">{p.subtitle}</p>}
        <div className="rp-body">
          {sections.map(([k, l]) => {
            const v = p.content[k];
            if (typeof v !== 'string' || !v.trim()) return null;
            return (
              <section key={k} className="rp-section">
                {p.standalone ? <h2 className="rp-sec-title">{l}</h2> : <h3 className="rp-sec-title">{l}</h3>}
                <p className="rp-text">{v}</p>
              </section>
            );
          })}
        </div>
        <footer className="rp-sign">
          <p>Registro de enfermagem assinado por <b>{p.author}</b></p>
          {(p.coren || p.signedAt) && <p>{[p.coren ? `COREN ${p.coren}` : null, p.signedAt ? `Assinado em ${dateTime(p.signedAt)}` : null].filter(Boolean).join(' • ')}</p>}
        </footer>
        <p className="rp-notice">{p.notice ?? 'Documento informativo; não substitui avaliação médica.'}</p>
      </div>
    </article>
  );
}
