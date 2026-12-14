import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime, money } from '../../lib/format';
import { Alert, Badge, Button, Dialog, Empty, ErrorState, Field, Loading, fieldError } from '../../ui/ui';
import { DocLink } from '../../ui/DocViewer';
import { InvoiceItem } from '../carteira/CourtesyDocument';

const TONE: Record<string, string> = { CONFIRMADO: '', CANCELADO: 'dark', RECUSADO: 'red', BLOQUEADO: 'red', FALHA: 'orange', SALDO_INSUFICIENTE: 'orange', ENVIO_INCERTO: 'orange' };
const STEPS = [['PROGRAMADO', 'Programado'], ['EM_PROCESSAMENTO', 'Em processamento'], ['PAGO', 'Pago']] as const;
const stepIndex = (stage: string) => (stage === 'PAGO' ? 2 : stage === 'EM_PROCESSAMENTO' ? 1 : stage === 'PROGRAMADO' ? 0 : -1);
const WEEK = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
/** AAAA-MM-DD → 15/01/2027 (sexta-feira). */
function dayLabel(d?: string | null, weekday = true) {
  if (!d) return '—';
  const br = `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
  return weekday ? `${br} (${WEEK[new Date(`${d}T12:00:00Z`).getUTCDay()]})` : br;
}
const DECLARATION = 'Declaro, para fins de comprovação, que recebi da ONEMA SAÚDE o valor acima identificado, referente ao repasse pelos serviços profissionais prestados.';

/** Comprovante de Recebimento de Repasse: só para repasse pago; aceite expresso gera o PDF e envia à Central. */
function ReceiptDoc({ p, onDone }: { p: any; onDone: () => void }) {
  const doc = p.receiptDoc;
  const send = useSubmit<any>();
  const [open, setOpen] = useState(false);
  const [accept, setAccept] = useState(false);
  if (!doc || doc.state === 'NAO_DISPONIVEL') return null;
  async function confirm() {
    const r = await send.run('POST', `/api/specialist/payouts/${p.id}/receipt`, { accept: true });
    if (r) { setOpen(false); setAccept(false); }
    onDone();
  }
  return (
    <div className="payout-receipt small mt">
      <div className="row between"><strong>Comprovante de Recebimento de Repasse</strong><Badge tone={doc.state === 'ENVIADO' ? '' : 'orange'}>{doc.label}</Badge></div>
      {doc.state === 'ENVIADO' ? (
        <div>{doc.number} · enviado {dateTime(doc.sentAt)} · <DocLink url={doc.pdfUrl} name="Ver comprovante" /></div>
      ) : (<>
        {doc.error && <p className="caution mb0">{doc.error}</p>}
        <p className="mb0 mt"><button type="button" className="btn sm deep" onClick={() => setOpen(true)}>{doc.error ? 'Tentar enviar novamente' : 'Confirmar recebimento e enviar'}</button></p>
      </>)}
      <Dialog open={open} title="Comprovante de Recebimento de Repasse" onClose={() => setOpen(false)}>
        <p className="mb0">Valor recebido</p>
        <p className="display-light mb0"><strong>{money(p.netCents)}</strong></p>
        <p className="small muted">{p.label}{p.confirmedAt ? ` · Pix pago em ${dateTime(p.confirmedAt)}` : ''}</p>
        <p>{DECLARATION}</p>
        <label className="choice"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /><span>Li e confirmo o recebimento do valor acima.</span></label>
        <Alert error={send.error} />
        <div className="row mt">
          <Button type="button" className="deep" busy={send.busy} disabled={!accept} onClick={confirm}>Confirmar recebimento e enviar</Button>
          <button type="button" className="btn secondary" onClick={() => setOpen(false)}>Cancelar</button>
        </div>
      </Dialog>
    </div>
  );
}

const KEY_TYPES = [['CPF', 'CPF (recomendado)'], ['EMAIL', 'E-mail'], ['PHONE', 'Celular'], ['EVP', 'Chave aleatória']] as const;

/** NFS-e da especialista (taxa de integração ONEMA ONE): somente as notas da própria conta. */
function MyInvoices() {
  const { data, error, reload } = useApi<{ documents: any[] }>('/api/wallet/fiscal-documents?scope=ESPECIALISTA');
  const resend = useSubmit();
  const [sent, setSent] = useState<string | null>(null);
  return (
    <section className="flow-card mt">
      <h2>Minhas notas fiscais</h2>
      {error ? <ErrorState error={error} onRetry={reload} /> : !data ? <Loading /> : !data.documents.length
        ? <p className="small muted">Nenhuma nota ainda. A NFS-e da taxa de integração ONEMA ONE aparece aqui após a confirmação do pagamento e a autorização da prefeitura.</p>
        : <ul className="list">{data.documents.map((d) => <InvoiceItem key={d.id} d={d} resend={resend} sent={sent === d.id} onSent={setSent} />)}</ul>}
      <Alert error={resend.error} />
    </section>
  );
}

/** Repasses da especialista: chave Pix (com verificação forte) e situação de cada repasse. Sem preço do paciente. */
export function MyPayoutsPage() {
  const { data, error, loading, reload, setData } = useApi<any>('/api/specialist/payouts');
  const save = useSubmit<any>();
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ pixKeyType: 'CPF', pixKey: '', holderName: '', password: '' });
  useEffect(() => { document.title = 'Meu Financeiro · ONEMA SAÚDE'; }, []);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const d = data.destination;
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await save.run('PUT', '/api/specialist/bank-destination', f);
    if (r) { setData({ ...data, destination: r.destination }); setEdit(false); setF({ ...f, pixKey: '', password: '' }); }
  }
  return (
    <div className="flow">
      <div className="eyebrow-teal">Rede ONEMA ONE</div>
      <h1 className="display-light">Meu Financeiro</h1>
      <p className="lead">{data.rule}</p>

      <section className="flow-card">
        <h2>Chave Pix para receber</h2>
        {d && !edit ? (
          <>
            <p className="mb0"><strong>{d.pixKeyType} {d.maskedKey}</strong> · {d.holderName} <Badge tone={d.status === 'VERIFICADA' ? '' : 'orange'}>{d.status === 'VERIFICADA' ? 'Verificada' : 'Em conferência pela Central'}</Badge></p>
            {new Date(d.availableFrom) > new Date() && <p className="small caution mt">Por segurança, repasses para esta chave ficam liberados a partir de {dateTime(d.availableFrom)}.</p>}
            <p className="mt"><button type="button" className="linklike" onClick={() => setEdit(true)}>Trocar chave Pix</button></p>
          </>
        ) : (
          <form onSubmit={submit} noValidate>
            <p className="small muted">Use uma chave em seu nome (de preferência o seu CPF: a conferência é imediata). Trocar a chave bloqueia novos repasses por 24 h e passa por dupla conferência da Central.</p>
            <div className="form-grid">
              <Field label="Tipo de chave"><select value={f.pixKeyType} onChange={(e) => setF({ ...f, pixKeyType: e.target.value })}>{KEY_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="Chave Pix" error={fieldError(save.error, 'pixKey')}><input type="text" autoComplete="off" value={f.pixKey} onChange={(e) => setF({ ...f, pixKey: e.target.value })} /></Field>
              <Field label="Nome do titular" error={fieldError(save.error, 'holderName')}><input type="text" autoComplete="name" value={f.holderName} onChange={(e) => setF({ ...f, holderName: e.target.value })} /></Field>
              <Field label="Sua senha (confirmação)" error={fieldError(save.error, 'password')}><input type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
            </div>
            <Alert error={save.error && !Array.isArray(save.error.details) ? save.error : null} />
            <div className="row"><Button className="deep" busy={save.busy}>Salvar chave Pix</Button>{d && <button type="button" className="btn secondary" onClick={() => setEdit(false)}>Cancelar</button>}</div>
          </form>
        )}
      </section>

      <section className="flow-card mt">
        <h2>Repasses</h2>
        <p className="small muted">Programado → em processamento → pago. O comprovante aparece depois da confirmação do Pix.</p>
        {!data.payouts.length ? <Empty title="Nenhum repasse ainda." /> : (
          <ul className="list">{data.payouts.map((p: any) => (
            <li key={p.id}>
              <div className="row between"><strong>{p.label}</strong><Badge tone={TONE[p.status] ?? 'blue'}>{p.statusLabel}</Badge></div>
              {p.forecastDate && (
                <dl className="payout-schedule small">
                  <div><dt>Atendimento validado</dt><dd>{dayLabel(p.validatedDate)}</dd></div>
                  <div><dt>Repasse contratado</dt><dd>{money(p.grossCents)}</dd></div>
                  <div><dt>Previsão / limite</dt><dd>{dayLabel(p.forecastDate, false)} / {dayLabel(p.limitDate, false)}{p.revisedForecastDate && p.stage !== 'PAGO' && <> · <strong>previsão revisada {dayLabel(p.revisedForecastDate, false)}</strong></>}</dd></div>
                </dl>
              )}
              <ol className="payout-steps small" aria-label="Situação do repasse">
                {STEPS.map(([k, l], i) => <li key={k} className={stepIndex(p.stage) >= i ? 'done' : ''} aria-current={stepIndex(p.stage) === i ? 'step' : undefined}>{l}</li>)}
              </ol>
              <div className="small muted">
                {p.completedAt ? `Concluído ${dateTime(p.completedAt)} · ` : ''}Bruto {money(p.grossCents)}{p.withholdingCents ? ` · retenções ${money(p.withholdingCents)}` : ''} · <strong>líquido {money(p.netCents)}</strong>
                {!p.forecastDate && p.dueAt && !p.confirmedAt && ` · previsão até ${dateTime(p.dueAt)}`}{p.confirmedAt && ` · pago ${dateTime(p.confirmedAt)}`}
                {p.receiptUrl && <> · <a href={p.receiptUrl} target="_blank" rel="noopener noreferrer">comprovante</a></>}{p.transferRef && ` · Pix …${p.transferRef}`}
              </div>
              {p.note && <div className="small">{p.note}</div>}
              <ReceiptDoc p={p} onDone={reload} />
            </li>
          ))}</ul>
        )}
      </section>
      <MyInvoices />
      <p><Link to="/especialista">Voltar às ofertas</Link></p>
    </div>
  );
}
