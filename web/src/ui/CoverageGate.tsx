import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { get } from '../lib/api';
import { inServiceArea } from '../lib/coverage';
import { Button, Dialog, Field } from './ui';

const KEY = 'onema.cobertura.cep';
const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

/**
 * Área de atendimento (RT, 13/11/2026): toda a cidade de São Paulo. Ao entrar na solicitação, a pessoa informa o CEP;
 * fora da área, explicamos antes de qualquer cadastro ou pagamento. O servidor confere de novo o CEP do endereço.
 */
export function CoverageGate({ children }: { children: ReactNode }) {
  const [ok, setOk] = useState(() => { const c = saved(); return !!c && inServiceArea(c); });
  const [cep, setCep] = useState('');
  const [out, setOut] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const accept = () => { try { localStorage.setItem(KEY, cep); } catch { /* sem armazenamento */ } setOk(true); };
  // Ajustes MVP v1.1: o CEP é conferido na base pública (ViaCEP via API); se a consulta falhar, vale a regra local da área.
  async function check() {
    if (cep.replace(/\D/g, '').length !== 8 || busy) return;
    if (!inServiceArea(cep)) { setOut(true); return; }
    setBusy(true);
    try {
      const r = await get<any>(`/api/cep/${cep.replace(/\D/g, '')}`);
      if (r.city && r.city.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() !== 'sao paulo') setOut(true); else accept();
    } catch (e: any) {
      if (e?.status === 404) setUnknown(true); else accept();
    } finally { setBusy(false); }
  }
  const reset = () => { setOut(false); setUnknown(false); setCep(''); };
  return (
    <>
      {children}
      <Dialog open={!ok} title="Onde será o atendimento?" onClose={() => { /* obrigatório */ }}>
        {unknown && !out ? (
          <>
            <p><strong>Não encontramos este CEP.</strong> Confira os números ou informe a região do atendimento.</p>
            <p>O atendimento será na <strong>cidade de São Paulo</strong>?</p>
            <div className="row">
              <button type="button" className="btn deep" onClick={accept}>Sim, na cidade de São Paulo</button>
              <button type="button" className="btn secondary" onClick={() => setOut(true)}>Não, em outra cidade</button>
            </div>
            <button type="button" className="linklike mt" onClick={reset}>Tentar outro CEP</button>
          </>
        ) : !out ? (
          <>
            <p>A ONEMA SAÚDE atende em <strong>toda a cidade de São Paulo</strong>. Informe o CEP de onde o cuidado será realizado.</p>
            <Field label="CEP do atendimento"><input type="text" inputMode="numeric" autoComplete="postal-code" maxLength={9} value={cep}
              onChange={(e) => setCep(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') check(); }} placeholder="00000-000" /></Field>
            <Button className="deep block" disabled={cep.replace(/\D/g, '').length !== 8 || busy} onClick={check}>{busy ? 'Verificando…' : 'Continuar'}</Button>
          </>
        ) : (
          <>
            <p><strong>Ainda não atendemos nesse CEP.</strong> No momento, os atendimentos são somente na cidade de São Paulo.</p>
            <p>Você ainda pode <Link to="/#catalogo">conhecer os cuidados</Link> e tirar dúvidas com a Kary.</p>
            <p className="small muted">Fale com a gente pelo e-mail atendimento@onemasaude.com.br para saber quando chegaremos à sua região.</p>
            <div className="row"><button type="button" className="btn secondary" onClick={reset}>Tentar outro CEP</button>
              <Link to="/" className="btn deep">Voltar ao início</Link></div>
          </>
        )}
      </Dialog>
    </>
  );
}
