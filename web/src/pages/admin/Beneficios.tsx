import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi, useSubmit } from '../../lib/hooks';
import { date, dateTime, money } from '../../lib/format';
import { Alert, Badge, Button, Dialog, Empty, ErrorState, Field, Loading, PageHeader, fieldError } from '../../ui/ui';

/**
 * ONEMA-INT-001 v1.1 — painel RT/CEO: ONEMA Voucher (conceder benefício), tarifas por modalidade, piloto de cobrança real e
 * comprovantes. RT = Avaliador/RT; CEO = Administrador PRIME (verificação também no servidor).
 */
const KIND_LABEL: Record<string, string> = { PERCENTUAL: 'Percentual', VALOR_FIXO: 'Valor fixo', CORTESIA_INTEGRAL: 'Cortesia integral (100%)' };
const REASON_LABEL: Record<string, string> = { RELACIONAMENTO: 'Relacionamento', PARCERIA: 'Parceria', ACAO_SOCIAL: 'Ação social', COMPENSACAO: 'Compensação', CAMPANHA: 'Campanha', CORTESIA: 'Cortesia' };
const STATUS_TONE: Record<string, string> = { ATIVO: '', RESERVADO: 'dark', UTILIZADO: 'dark', EXPIRADO: 'red', REVOGADO: 'red' };
const STATUS_LABEL: Record<string, string> = { ATIVO: 'Ativo', RESERVADO: 'Reservado', UTILIZADO: 'Utilizado', EXPIRADO: 'Expirado', REVOGADO: 'Revogado' };
const reais = (s: string) => Math.round(Number(s.replace(/\./g, '').replace(',', '.')) * 100);
const pctToBps = (s: string) => Math.round(Number(s.replace(',', '.')) * 100);
const bpsPct = (bps: number) => `${(bps / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;

export function BeneficiosPage() {
  const { has } = useAuth();
  const canEdit = has('AVALIADOR_RT', 'ADMIN_PRIME');
  const [tab, setTab] = useState('vouchers');
  const tabs: [string, string][] = [['vouchers', 'ONEMA Voucher'], ['tarifas', 'Tarifas do checkout'], ['piloto', 'Piloto Asaas'], ['documentos', 'Comprovantes']];
  return (
    <>
      <PageHeader kicker="Gestão RT/CEO" title="Voucher e pagamentos">
        <p>Benefícios individuais antes da cobrança, tarifas por modalidade (Pix, boleto, crédito 1–6x, débito), piloto da conta oficial e comprovantes de cortesia. Motivo e subsídio são internos: o paciente nunca vê.</p>
      </PageHeader>
      <div className="pills" role="tablist">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'vouchers' && <Vouchers canEdit={canEdit} />}
      {tab === 'tarifas' && <Fees canEdit={canEdit} />}
      {tab === 'piloto' && <Pilot canEdit={canEdit} />}
      {tab === 'documentos' && <Documents />}
    </>
  );
}

function Vouchers({ canEdit }: { canEdit: boolean }) {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const { data, error, loading, reload } = useApi<any>(`/api/admin/vouchers?${new URLSearchParams({ ...(q ? { q } : {}), ...(status ? { status } : {}) })}`);
  const [granting, setGranting] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      {canEdit && <div className="row mt"><Button className="green" onClick={() => setGranting(true)}>Conceder benefício</Button></div>}
      <section className="surface mt">
        <div className="row">
          <input type="search" placeholder="Buscar por código, nome ou e-mail" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar voucher" />
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">Todos os status</option>{Object.entries(STATUS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
        {loading && !data ? <Loading /> : error ? <ErrorState error={error} onRetry={reload} /> : !data.vouchers.length ? <Empty title="Nenhum voucher." /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>ID</th><th>Beneficiário</th><th>Serviço</th><th>Tipo</th><th>Validade</th><th>Usos</th><th>Status</th><th /></tr></thead>
            <tbody>{data.vouchers.map((v: any) => (
              <tr key={v.id}><td className="mono">{v.code}</td><td>{v.beneficiary.name}<div className="small muted">{v.beneficiary.email}</div></td><td>{v.itemCode === 'ACADEMY_JORNADA' ? 'Jornada de Integração' : v.itemCode}</td>
                <td>{KIND_LABEL[v.kind]}{v.kind === 'PERCENTUAL' ? ` · ${bpsPct(v.value)}` : v.kind === 'VALOR_FIXO' ? ` · ${money(v.value)}` : ''}{v.noPayout ? ' · sem repasse' : ''}</td>
                <td className="nowrap">{date(`${v.validFrom}T12:00:00Z`)} a {date(`${v.validTo}T12:00:00Z`)}</td><td>{v.used}/{v.maxUses}{v.reserved ? ` (+${v.reserved} reservado)` : ''}</td>
                <td><Badge tone={STATUS_TONE[v.status]}>{STATUS_LABEL[v.status]}</Badge></td><td><button className="linklike" onClick={() => setOpen(v.id)}>Detalhes</button></td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <Dialog open={granting} title="Conceder benefício — ONEMA Voucher" onClose={() => setGranting(false)}>
        {granting && <GrantForm onDone={() => { setGranting(false); reload(); }} />}
      </Dialog>
      <Dialog open={!!open} title="Voucher" onClose={() => setOpen(null)}>
        {open && <VoucherDetail id={open} canEdit={canEdit} onChange={reload} />}
      </Dialog>
    </>
  );
}

function GrantForm({ onDone }: { onDone: () => void }) {
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState<'CAT' | 'ACADEMY'>('CAT');
  const academy = target === 'ACADEMY';
  const { data: found } = useApi<any>(search.trim().length >= 2 ? `/api/admin/billing/patients?q=${encodeURIComponent(search.trim())}${academy ? '&scope=ESPECIALISTA' : ''}` : null);
  const [beneficiary, setBeneficiary] = useState<any>(null);
  const [responsible, setResponsible] = useState<any>(null);
  const [respSearch, setRespSearch] = useState('');
  const { data: respFound } = useApi<any>(respSearch.trim().length >= 2 ? `/api/admin/billing/patients?q=${encodeURIComponent(respSearch.trim())}` : null);
  const [itemCode, setItemCode] = useState('CAT-01');
  const [kind, setKind] = useState('PERCENTUAL');
  const [value, setValue] = useState('');
  const [validTo, setValidTo] = useState('');
  const [maxUses, setMaxUses] = useState(1);
  const [reasonCategory, setReasonCategory] = useState('RELACIONAMENTO');
  const [reasonText, setReasonText] = useState('');
  const [confirmSubsidy, setConfirmSubsidy] = useState(false);
  const [noPayout, setNoPayout] = useState(false);
  const preview = useSubmit<any>();
  const save = useSubmit<any>();
  const [impact, setImpact] = useState<any>(null);
  const code = academy ? 'ACADEMY_JORNADA' : itemCode.trim().toUpperCase();
  const canNoPayout = !academy && kind === 'CORTESIA_INTEGRAL';
  const sendNoPayout = canNoPayout && noPayout;
  const numValue = kind === 'PERCENTUAL' ? pctToBps(value || '0') : kind === 'VALOR_FIXO' ? reais(value || '0') : 0;
  async function calc() {
    const r = await preview.run('POST', '/api/admin/vouchers/preview', { itemCode: code, kind, value: numValue, noPayout: sendNoPayout });
    if (r) { setImpact(r.impact); setConfirmSubsidy(false); }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!beneficiary) return;
    const r = await save.run('POST', '/api/admin/vouchers', {
      beneficiaryId: beneficiary.id, responsibleId: responsible?.id ?? null, itemCode: code, kind, value: numValue,
      validTo, maxUses, reasonCategory, reasonText, confirmSubsidy, noPayout: sendNoPayout,
    });
    if (r) onDone();
  }
  const negative = impact && impact.balanceCents < 0;
  return (
    <form onSubmit={submit}>
      <Field label="Benefício para">
        <select value={target} onChange={(e) => { setTarget(e.target.value as 'CAT' | 'ACADEMY'); setBeneficiary(null); setResponsible(null); setImpact(null); }}>
          <option value="CAT">Serviço do catálogo (CAT)</option>
          <option value="ACADEMY">ONEMA Academy · Jornada de Integração (ONEMA ONE)</option>
        </select>
      </Field>
      <Field label={academy ? 'Especialista (cadastro existente)' : 'Beneficiário (cadastro existente)'} hint="Busque por nome, e-mail ou ID.">
        {beneficiary ? <div className="row between"><span><strong>{beneficiary.name}</strong> · {beneficiary.email}</span><button type="button" className="linklike" onClick={() => setBeneficiary(null)}>Trocar</button></div> : (
          <>
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Nome, e-mail ou ID" />
            {found?.patients?.length > 0 && <ul className="list">{found.patients.map((p: any) => <li key={p.id}><button type="button" className="linklike" onClick={() => setBeneficiary(p)}>{p.name} · {p.email}</button></li>)}</ul>}
          </>
        )}
      </Field>
      {!academy && <Field label="Responsável autorizado (opcional)" hint="Pode usar o benefício pelo próprio acesso.">
        {responsible ? <div className="row between"><span>{responsible.name} · {responsible.email}</span><button type="button" className="linklike" onClick={() => setResponsible(null)}>Remover</button></div> : (
          <>
            <input type="search" value={respSearch} onChange={(e) => setRespSearch(e.target.value)} placeholder="Nome, e-mail ou ID" />
            {respFound?.patients?.length > 0 && <ul className="list">{respFound.patients.map((p: any) => <li key={p.id}><button type="button" className="linklike" onClick={() => setResponsible(p)}>{p.name} · {p.email}</button></li>)}</ul>}
          </>
        )}
      </Field>}
      <div className="two">
        {academy ? <Field label="Serviço"><input value="Jornada de Integração (ONEMA ONE)" readOnly /></Field> : (
          <Field label="Serviço (CAT)" hint="O preço-base do catálogo não muda." error={fieldError(save.error ?? preview.error, 'itemCode')}>
            <input value={itemCode} onChange={(e) => { setItemCode(e.target.value); setImpact(null); }} placeholder="CAT-02A" />
          </Field>
        )}
        <Field label="Tipo">
          <select value={kind} onChange={(e) => { setKind(e.target.value); setImpact(null); }}>{Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </Field>
      </div>
      {kind !== 'CORTESIA_INTEGRAL' && (
        <Field label={kind === 'PERCENTUAL' ? 'Percentual de desconto (%)' : 'Valor do desconto (R$)'} hint="Limitado ao preço do serviço.">
          <input inputMode="decimal" value={value} onChange={(e) => { setValue(e.target.value); setImpact(null); }} placeholder={kind === 'PERCENTUAL' ? '30' : '50,00'} />
        </Field>
      )}
      {canNoPayout && (
        <label className="choice mt">
          <input type="checkbox" checked={noPayout} onChange={(e) => { setNoPayout(e.target.checked); setImpact(null); }} />
          <span><strong>Sem repasse ao especialista</strong> — o atendimento desta cortesia não gera repasse.</span>
        </label>
      )}
      <div className="two">
        <Field label="Válido até" error={fieldError(save.error, 'validTo')}><input type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} required /></Field>
        <Field label="Quantidade de utilizações"><input type="number" min={1} max={50} value={maxUses} onChange={(e) => setMaxUses(Number(e.target.value))} /></Field>
      </div>
      <div className="two">
        <Field label="Motivo (interno)"><select value={reasonCategory} onChange={(e) => setReasonCategory(e.target.value)}>{Object.entries(REASON_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Descrição do motivo (interno, obrigatório)" error={fieldError(save.error, 'reasonText')}><input value={reasonText} onChange={(e) => setReasonText(e.target.value)} maxLength={500} /></Field>
      </div>
      <Button type="button" className="secondary" busy={preview.busy} onClick={calc}>Ver impacto antes de autorizar</Button>
      <Alert error={preview.error} />
      {impact && (
        <div className="price-box mt">
          <div className="price-line"><span>{impact.itemCode} · {impact.itemName}</span><strong>{money(impact.priceCents)}</strong></div>
          <div className="price-line"><span>Benefício</span><strong>− {money(impact.discountCents)}</strong></div>
          <div className="price-line"><span>{impact.academy ? 'Especialista paga antes de cartão' : 'Cliente paga antes de cartão'}</span><strong>{money(impact.clientPaysCents)}</strong></div>
          {!impact.academy && <div className="price-line"><span>{impact.noPayout ? 'Repasse especialista (sem repasse)' : 'Repasse especialista (integral)'}</span><strong>{money(impact.payoutCents)}</strong></div>}
          <div className="price-line total"><span>Saldo antes de custos</span><strong>{money(impact.balanceCents)}</strong></div>
          {negative && (
            <label className="choice mandatory mt">
              <input type="checkbox" checked={confirmSubsidy} onChange={(e) => setConfirmSubsidy(e.target.checked)} />
              <span>Confirmo o subsídio ONEMA de <strong>{money(impact.subsidyCents)}</strong> (saldo negativo). Fica registrado com meu nome e a data.</span>
            </label>
          )}
        </div>
      )}
      <Alert error={save.error} />
      <div className="row mt">
        <Button className="green" busy={save.busy} disabled={!beneficiary || !impact || (negative && !confirmSubsidy) || reasonText.trim().length < 5 || !validTo}>Autorizar</Button>
        <Button type="button" className="ghost" onClick={onDone}>Cancelar</Button>
      </div>
    </form>
  );
}

function VoucherDetail({ id, canEdit, onChange }: { id: string; canEdit: boolean; onChange: () => void }) {
  const { data, error, loading, reload } = useApi<any>(`/api/admin/vouchers/${id}`);
  const act = useSubmit<any>();
  const [note, setNote] = useState('');
  const [validTo, setValidTo] = useState('');
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const v = data.voucher;
  async function revoke() { if (await act.run('POST', `/api/admin/vouchers/${id}/revoke`, { note })) { reload(); onChange(); } }
  async function extend() { if (await act.run('POST', `/api/admin/vouchers/${id}/update`, { validTo, note })) { reload(); onChange(); } }
  return (
    <>
      <dl className="kv">
        <dt>ID</dt><dd className="mono">{v.code}</dd>
        <dt>Status</dt><dd><Badge tone={STATUS_TONE[v.status]}>{STATUS_LABEL[v.status]}</Badge></dd>
        <dt>Beneficiário</dt><dd>{v.beneficiary.name}{v.responsible ? ` · responsável: ${v.responsible.name}` : ''}</dd>
        <dt>Serviço</dt><dd>{v.itemCode === 'ACADEMY_JORNADA' ? 'Jornada de Integração (ONEMA ONE)' : v.itemCode} · {KIND_LABEL[v.kind]}{v.noPayout ? ' · sem repasse' : ''}</dd>
        <dt>Motivo (interno)</dt><dd>{REASON_LABEL[v.reasonCategory]} — {v.reasonText}</dd>
        {v.preview && <><dt>Impacto autorizado</dt><dd>Cliente {money(v.preview.clientPaysCents)} · repasse {money(v.preview.payoutCents)} · saldo {money(v.preview.balanceCents)}{v.subsidyConfirmed ? ' · subsídio confirmado' : ''}</dd></>}
        <dt>Concedido por</dt><dd>{v.createdBy} · {dateTime(v.createdAt)}</dd>
      </dl>
      <h3>Histórico</h3>
      <ul className="list">{data.events.map((e: any, i: number) => <li key={i}><strong>{e.action}</strong> <span className="small muted">· {e.actor ?? 'sistema'} · {dateTime(e.created_at)}{e.meta?.note ? ` · ${e.meta.note}` : ''}</span></li>)}</ul>
      {data.redemptions.length > 0 && <>
        <h3>Usos</h3>
        <ul className="list">{data.redemptions.map((r: any) => <li key={r.order_id}>{r.item_code} · {money(r.discount_cents)} · {r.status}{r.subsidy_cents ? ` · subsídio ${money(r.subsidy_cents)}` : ''} <span className="small muted">· {dateTime(r.created_at)}</span></li>)}</ul>
      </>}
      {canEdit && ['ATIVO', 'RESERVADO', 'EXPIRADO'].includes(v.status) && (
        <div className="mt">
          <Field label="Observação (obrigatória)"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <div className="row">
            <input type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} aria-label="Nova data final" />
            <Button className="secondary sm" disabled={!validTo || note.trim().length < 5} busy={act.busy} onClick={extend}>Alterar validade</Button>
            {v.status !== 'EXPIRADO' && <Button className="ghost sm" disabled={note.trim().length < 5} busy={act.busy} onClick={revoke}>Revogar</Button>}
          </div>
          <Alert error={act.error} />
        </div>
      )}
    </>
  );
}

function Fees({ canEdit }: { canEdit: boolean }) {
  const { data, error, loading, reload } = useApi<any>('/api/admin/billing/fees');
  const save = useSubmit<any>();
  const [form, setForm] = useState<any>(null);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const c = data.current;
  const f = form ?? {
    pixEnabled: c.pixEnabled, boletoEnabled: c.boletoEnabled, creditEnabled: c.creditEnabled, creditMaxInstallments: c.creditMaxInstallments,
    bands: (c.creditBands.length ? c.creditBands : [{ from: 1, to: 1, fixedCents: 0, bps: 0 }, { from: 2, to: 6, fixedCents: 0, bps: 0 }])
      .map((b: any) => ({ from: b.from, to: b.to, fixed: (b.fixedCents / 100).toFixed(2).replace('.', ','), pct: (b.bps / 100).toString().replace('.', ',') })),
    debitEnabled: c.debitEnabled, debitFixed: (c.debitFixedCents / 100).toFixed(2).replace('.', ','), debitPct: (c.debitBps / 100).toString().replace('.', ','),
    minCharge: (c.minChargeCents / 100).toFixed(2).replace('.', ','), note: '',
  };
  const set = (p: any) => setForm({ ...f, ...p });
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await save.run('POST', '/api/admin/billing/fees', {
      pixEnabled: f.pixEnabled, boletoEnabled: f.boletoEnabled, creditEnabled: f.creditEnabled, creditMaxInstallments: Number(f.creditMaxInstallments),
      creditBands: f.bands.map((b: any) => ({ from: Number(b.from), to: Number(b.to), fixedCents: reais(b.fixed || '0'), bps: pctToBps(b.pct || '0') })),
      debitEnabled: f.debitEnabled, debitFixedCents: reais(f.debitFixed || '0'), debitBps: pctToBps(f.debitPct || '0'), minChargeCents: reais(f.minCharge || '5'), note: f.note,
    });
    if (r) { setForm(null); reload(); }
  }
  return (
    <>
      <section className="surface mt">
        <h2>Tabela vigente · versão {c.version}</h2>
        <p className="small muted">Pix {c.pixEnabled ? 'ativo' : 'inativo'} · boleto {c.boletoEnabled ? 'ativo' : 'inativo'} · crédito {c.creditEnabled ? `até ${c.creditMaxInstallments}x` : 'bloqueado'} · débito {c.debitEnabled ? 'ativo' : 'inativo'} · mínimo {money(c.minChargeCents)}</p>
        {c.creditEnabled && <ul className="small">{c.creditBands.map((b: any) => <li key={b.from}>{b.from}x a {b.to}x: {money(b.fixedCents)} + {bpsPct(b.bps)}</li>)}</ul>}
        <p className="small muted">Fórmula: total = (preço − desconto + tarifa fixa) ÷ (1 − taxa). Pix e boleto sem acréscimo (tarifa assumida pela ONEMA). Preço, desconto, tarifa e total ficam congelados na confirmação do pedido.</p>
      </section>
      {canEdit && (
        <form className="surface mt" onSubmit={submit}>
          <h2>Nova versão</h2>
          <div className="row wrap">
            <label className="choice"><input type="checkbox" checked={f.pixEnabled} onChange={(e) => set({ pixEnabled: e.target.checked })} /> Pix</label>
            <label className="choice"><input type="checkbox" checked={f.boletoEnabled} onChange={(e) => set({ boletoEnabled: e.target.checked })} /> Boleto</label>
            <label className="choice"><input type="checkbox" checked={f.creditEnabled} onChange={(e) => set({ creditEnabled: e.target.checked })} /> Crédito</label>
            <label className="choice"><input type="checkbox" checked={f.debitEnabled} onChange={(e) => set({ debitEnabled: e.target.checked })} /> Débito (só se disponível no checkout hospedado do Asaas)</label>
          </div>
          {f.creditEnabled && <>
            <Field label="Parcelamento máximo"><select value={f.creditMaxInstallments} onChange={(e) => set({ creditMaxInstallments: e.target.value })}>{[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}x</option>)}</select></Field>
            <div className="table-wrap"><table>
              <thead><tr><th>De</th><th>Até</th><th>Tarifa fixa (R$)</th><th>Taxa (%)</th><th /></tr></thead>
              <tbody>{f.bands.map((b: any, i: number) => (
                <tr key={i}>
                  <td><input type="number" min={1} max={6} value={b.from} onChange={(e) => set({ bands: f.bands.map((x: any, j: number) => j === i ? { ...x, from: e.target.value } : x) })} /></td>
                  <td><input type="number" min={1} max={6} value={b.to} onChange={(e) => set({ bands: f.bands.map((x: any, j: number) => j === i ? { ...x, to: e.target.value } : x) })} /></td>
                  <td><input inputMode="decimal" value={b.fixed} onChange={(e) => set({ bands: f.bands.map((x: any, j: number) => j === i ? { ...x, fixed: e.target.value } : x) })} /></td>
                  <td><input inputMode="decimal" value={b.pct} onChange={(e) => set({ bands: f.bands.map((x: any, j: number) => j === i ? { ...x, pct: e.target.value } : x) })} /></td>
                  <td><button type="button" className="linklike" onClick={() => set({ bands: f.bands.filter((_: any, j: number) => j !== i) })}>Remover</button></td>
                </tr>
              ))}</tbody>
            </table></div>
            <button type="button" className="linklike" onClick={() => set({ bands: [...f.bands, { from: '', to: '', fixed: '0,00', pct: '0' }] })}>+ Faixa</button>
          </>}
          {f.debitEnabled && <div className="two">
            <Field label="Débito: tarifa fixa (R$)"><input inputMode="decimal" value={f.debitFixed} onChange={(e) => set({ debitFixed: e.target.value })} /></Field>
            <Field label="Débito: taxa (%)"><input inputMode="decimal" value={f.debitPct} onChange={(e) => set({ debitPct: e.target.value })} /></Field>
          </div>}
          <div className="two">
            <Field label="Valor mínimo por cobrança/parcela (R$)" hint="Mínimo do gateway."><input inputMode="decimal" value={f.minCharge} onChange={(e) => set({ minCharge: e.target.value })} /></Field>
            <Field label="Descrição da alteração" error={fieldError(save.error, 'note')}><input value={f.note} onChange={(e) => set({ note: e.target.value })} /></Field>
          </div>
          <Alert error={save.error} />
          <Button className="green" busy={save.busy}>Publicar nova versão</Button>
        </form>
      )}
      <section className="surface mt">
        <h2>Histórico</h2>
        <ul className="list">{data.history.map((h: any) => <li key={h.id}><strong>v{h.version}</strong> <span className="small muted">· vigência {dateTime(h.validFrom)} · {h.createdByName ?? 'sistema'} · {h.note ?? ''}</span></li>)}</ul>
      </section>
    </>
  );
}

function Pilot({ canEdit }: { canEdit: boolean }) {
  const { data, error, loading, reload } = useApi<any>('/api/admin/billing/pilot');
  const add = useSubmit<any>();
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  async function submit(e: FormEvent) { e.preventDefault(); if (await add.run('POST', '/api/admin/billing/pilot', { email, note })) { setEmail(''); setNote(''); reload(); } }
  async function remove(id: string) { if (await add.run('DELETE', `/api/admin/billing/pilot/${id}`)) reload(); }
  const KEY: Record<string, string> = { SEM_CHAVE: 'sem chave (pagamento simulado)', SANDBOX: 'Sandbox (testes)', PRODUCAO: 'Produção (conta oficial)' };
  return (
    <>
      <section className="surface mt">
        <h2>Provedor</h2>
        <p>Provedor: <strong>{data.provider === 'ASAAS' ? 'Asaas' : 'simulação'}</strong> · chave: <strong>{KEY[data.keyMode]}</strong> · piloto restrito: <strong>{data.pilotOnly ? 'sim' : 'não'}</strong></p>
        <p className="small muted">Com o piloto restrito, só as contas abaixo recebem cobrança real. As demais veem “pagamento em fase piloto” e nada é cobrado. Cortesia integral não gera cobrança e não depende do piloto.</p>
      </section>
      {canEdit && (
        <form className="surface mt" onSubmit={submit}>
          <h2>Incluir conta no piloto</h2>
          <div className="two">
            <Field label="E-mail da conta" error={fieldError(add.error, 'email')}><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
            <Field label="Observação"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          </div>
          <Alert error={add.error} />
          <Button className="green" busy={add.busy}>Incluir</Button>
        </form>
      )}
      <section className="surface mt">
        <h2>Contas no piloto</h2>
        {!data.users.length ? <Empty title="Nenhuma conta no piloto." /> : (
          <ul className="list">{data.users.map((u: any) => (
            <li key={u.userId}><div className="row between"><span><strong>{u.name}</strong> · {u.email}</span>{canEdit && <button className="linklike" onClick={() => remove(u.userId)}>Remover</button>}</div>
              <div className="small muted">{u.note ?? ''} · incluída por {u.addedBy ?? '—'} em {dateTime(u.addedAt)}</div></li>
          ))}</ul>
        )}
      </section>
    </>
  );
}

function Documents() {
  const { data, error, loading, reload } = useApi<any>('/api/admin/billing/documents');
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <section className="surface mt">
      <h2>Comprovantes de cortesia</h2>
      <p className="small muted">Emitidos automaticamente após a conclusão e a validação do atendimento em cortesia integral. Documento não fiscal; consulta registrada na auditoria.</p>
      {!data.documents.length ? <Empty title="Nenhum comprovante emitido." /> : (
        <ul className="list">{data.documents.map((d: any) => (
          <li key={d.id}><div className="row between"><Link to={`/carteira/documentos/${d.id}`}><strong>{d.number}</strong></Link><span className="small muted">{dateTime(d.issuedAt)}</span></div>
            <div className="small muted">{d.owner} · {d.data.service} · e-mail {d.emailSentAt ? `enviado em ${dateTime(d.emailSentAt)}` : 'não enviado'}</div></li>
        ))}</ul>
      )}
    </section>
  );
}
