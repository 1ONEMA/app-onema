/**
 * Painel RT · Termo de Adesão, Parceria e Responsabilidade Profissional: versão vigente, versão aceita, data e situação
 * por especialista, com exportação das evidências de aceite (CSV ou JSON; a exportação fica registrada na auditoria).
 */
import { useState } from 'react';
import { dateTime } from '../../lib/format';
import { useApi } from '../../lib/hooks';
import { Badge, Empty, ErrorState, Loading } from '../../ui/ui';

const TONE: Record<string, string> = { VIGENTE: '', REACEITE_PENDENTE: 'orange', PENDENTE: 'red', SEM_TERMO: 'dark' };

export function PartnerTermSection() {
  const { data, error, loading, reload } = useApi<any>('/api/admin/partner-term/acceptances');
  const [filter, setFilter] = useState<'TODOS' | 'PENDENTES'>('TODOS');
  const ev = (q: string) => `/api/admin/partner-term/evidence?${q}`;
  return (
    <section className="surface mt" aria-labelledby="pt-title">
      <h2 id="pt-title">Termo de parceria · aceites</h2>
      {loading && !data ? <Loading lines={3} /> : error ? <ErrorState error={error} onRetry={reload} /> : (<>
        <p className="small">Versão vigente: <strong>{data.current ? `${data.current.title} · ${data.current.docId ?? data.current.code} · ${data.current.versionLabel}` : 'nenhuma publicada'}</strong>
          {data.current && <span className="muted"> · hash {data.current.contentHash.slice(0, 12)}…</span>}</p>
        <p className="small muted">Sem o aceite da versão vigente a especialista não recebe nem aceita novas ofertas; atos já aceitos, histórico e repasses seguem normalmente. Aceite não é aprovação técnica.</p>
        <div className="row">
          <Badge>{data.totals.vigente} com aceite vigente</Badge> <Badge tone="orange">{data.totals.reaceitePendente} com novo aceite pendente</Badge> <Badge tone="red">{data.totals.pendente} sem aceite</Badge>
          <a className="btn sm secondary" href={ev('format=csv')} download>Exportar evidências (CSV)</a>
          <a className="btn sm secondary" href={ev('format=json')} download>Exportar evidências (JSON)</a>
        </div>
        <nav className="pills mt" aria-label="Filtro de aceites">{(['TODOS', 'PENDENTES'] as const).map((f) => <button key={f} type="button" className={filter === f ? 'active' : ''} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === 'TODOS' ? 'Todos' : 'Pendentes'}</button>)}</nav>
        {(() => {
          const rows = data.rows.filter((r: any) => filter === 'TODOS' || r.status !== 'VIGENTE');
          return !rows.length ? <Empty title="Nenhuma especialista nesta lista." /> : (
            <div className="table-wrap" tabIndex={0}><table><thead><tr><th>Especialista</th><th>Versão vigente</th><th>Versão aceita</th><th>Data do aceite</th><th>Situação</th><th /></tr></thead>
              <tbody>{rows.map((r: any) => (
                <tr key={r.userId}><td>{r.name}<br /><span className="small muted">{r.email}</span></td>
                  <td>{data.current?.versionLabel ?? '—'}</td><td>{r.acceptedVersionLabel ?? '—'}</td><td>{r.acceptedAt ? dateTime(r.acceptedAt) : '—'}</td>
                  <td><Badge tone={TONE[r.status] ?? 'dark'}>{r.statusLabel}</Badge></td>
                  <td>{r.acceptedVersion && <a className="small" href={ev(`format=json&userId=${r.userId}`)} download>Evidência</a>}</td></tr>
              ))}</tbody></table></div>
          );
        })()}
      </>)}
    </section>
  );
}
