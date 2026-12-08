import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Link, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { useOnline } from './lib/hooks';
import { get } from './lib/api';
import { applyUpdate, onUpdateAvailable } from './sw-register';
import { Kary } from './ui/Kary';
import { Footer } from './ui/Footer';
import { Logo } from './ui/Brand';
import { Dialog } from './ui/ui';
import { HeaderAvatar, resetHeaderAvatar } from './ui/HeaderAvatar';
import { IconBell, IconCog, IconDownload, IconHeart, IconHome, IconNurse, IconShield, IconUser, IconWallet } from './ui/icons';

interface NavItem { to: string; label: string; icon: ReactNode; end?: boolean; match?: string[] }

const CENTRAL_ROLES = ['OPERADOR_CENTRAL', 'ADMIN_PRIME', 'FINANCEIRO', 'AVALIADOR_RT', 'AUDITOR'] as const;

/** Ícone oficial do rodapé (glifo branco em quadrado azul, extraído do HTML de referência ONEMA_Premium_Final). */
type NavGlyph = 'home' | 'heart' | 'talk' | 'shield' | 'wallet' | 'list' | 'specialist' | 'calendar';
const glyph = (name: NavGlyph) => <img src={`/icons/nav/${name}.png`} alt="" width={40} height={40} className="bn-img" />;

/** Perfil da experiência: visitante, paciente, especialista ou equipe (Central/Admin/RT, fora do escopo do rodapé de 3 perfis). */
export function useProfile(): 'visitante' | 'paciente' | 'especialista' | 'equipe' {
  const { me, has } = useAuth();
  if (!me?.user) return 'visitante';
  if (has('PACIENTE')) return 'paciente';
  if (has('ESPECIALISTA')) return 'especialista';
  return 'equipe';
}

/**
 * Navegação por perfil (Ajustes de Telas, 29/11/2026): quatro itens, Início sempre primeiro.
 * Visitante: Início · Cuidado · Bem-estar · Entrar. Paciente: Início · Cuidado · Carteira · Minha Saúde.
 * Especialista: Início · Especialista · Agenda · Meu Painel. Equipes internas mantêm a navegação anterior.
 */
export function useNav() {
  const { has, isAdmin } = useAuth();
  const profile = useProfile();
  const home: NavItem = { to: '/', label: 'Início', icon: glyph('home'), end: true };
  const care: NavItem = { to: '/solicitar', label: 'Cuidado', icon: glyph('heart'), match: ['/solicitar', '/cuidados/'] };
  let bottom: NavItem[];
  let top: NavItem[];
  const mine: NavItem[] = [];
  if (profile === 'visitante') {
    bottom = [{ ...home, match: ['/'] }, care, { to: '/bem-estar', label: 'Bem-estar', icon: glyph('talk') }, { to: '/entrar', label: 'Entrar', icon: glyph('shield'), match: ['/entrar', '/cadastro', '/esqueci-senha'] }];
    top = bottom.slice(0, 3);
  } else if (profile === 'paciente') {
    bottom = [{ ...home, match: ['/', '/servicos', '/solicitacoes/'] }, care, { to: '/carteira', label: 'Carteira', icon: glyph('wallet'), match: ['/carteira', '/acompanhamento', '/telenfermagem'] },
      { to: '/minha-onema', label: 'Minha Saúde', icon: glyph('list'), match: ['/minha-onema', '/prime', '/convites', '/apoio/'] }];
    top = bottom;
  } else if (profile === 'especialista') {
    bottom = [{ ...home, match: ['/'] }, { to: '/especialista', label: 'Especialista', icon: glyph('specialist'), match: ['/especialista', '/academy', '/pops', '/especialista/candidatura', '/especialista/avaliacoes', '/especialista/telenfermagem'] },
      { to: '/especialista/agenda', label: 'Agenda', icon: glyph('calendar'), match: ['/especialista/agenda'] },
      { to: '/especialista/painel', label: 'Meu Painel', icon: glyph('list'), match: ['/especialista/painel', '/especialista/repasses', '/especialista/atendimentos', '/conta'] }];
    top = bottom;
  } else {
    const central: NavItem = { to: '/central', label: 'Central', icon: <IconShield /> };
    top = [
      { to: '/plataforma', label: 'Plataforma', icon: <IconWallet /> },
      { to: '/solicitar', label: 'Solicitar cuidado', icon: <IconHeart /> },
      { to: '/especialista', label: 'Área do especialista', icon: <IconNurse /> },
    ];
    // "Gestão" no topo deu lugar ao atalho Painel Gestor (mesmo destino, exibido para todos os perfis de equipe).
    bottom = [{ to: '/', label: 'Início', icon: <IconHome />, end: true }, central, { to: '/admin', label: 'Gestão', icon: <IconCog /> }, { to: '/avisos', label: 'Avisos', icon: <IconBell /> }, { to: '/conta', label: 'Conta', icon: <IconUser /> }];
  }
  // Painel Gestor (Ajustes de navegação e perfis, 08/12/2026): atalho permanente para /admin, só para perfis de equipe
  // (os mesmos que a rota /admin aceita). Paciente e especialista nunca veem o atalho.
  return { top, mine, bottom, profile, showCentral: has(...CENTRAL_ROLES), showGestor: isAdmin };
}

/** Destaque da aba ativa: o item mais específico que cobre a rota atual (ex.: /especialista/agenda → Agenda, não Especialista). */
function activeIndex(items: NavItem[], path: string) {
  let best = -1; let len = -1;
  items.forEach((n, i) => {
    for (const m of n.match ?? [n.to]) {
      const hit = m === '/' ? path === '/' : m.endsWith('/') ? path.startsWith(m) : path === m || path.startsWith(`${m}/`);
      if (hit && m.length > len) { best = i; len = m.length; }
    }
  });
  return best;
}

/** Rodapé fixo do celular (também usado nas telas de entrada/cadastro). */
export function BottomNav() {
  const { bottom } = useNav();
  const loc = useLocation();
  const active = activeIndex(bottom, loc.pathname);
  return (
    <nav className="bottomnav" aria-label="Navegação principal (celular)">
      {bottom.map((n, i) => (
        <Link key={n.to} to={n.to} className={i === active ? 'active' : undefined} aria-current={i === active ? 'page' : undefined}>
          <span className="bn-icon">{n.icon}</span><span>{n.label}</span>
        </Link>
      ))}
    </nav>
  );
}

/** Selo PRIME do cabeçalho: consultado uma vez por sessão do paciente (o servidor decide se o direito está ativo). */
const primeCache = new Map<string, boolean>();
function usePrimeBadge(userId?: string) {
  const [active, setActive] = useState(() => (userId ? primeCache.get(userId) ?? false : false));
  useEffect(() => {
    if (!userId) { setActive(false); return; }
    if (primeCache.has(userId)) { setActive(primeCache.get(userId)!); return; }
    let alive = true;
    get<{ active: boolean }>('/api/prime/status').then((r) => { primeCache.set(userId, !!r.active); if (alive) setActive(!!r.active); }).catch(() => {});
    return () => { alive = false; };
  }, [userId]);
  return active;
}

/** Instalação do PWA: usa o prompt nativo quando existe; senão mostra o passo a passo. */
function useInstall() {
  const [prompt, setPrompt] = useState<any>(null);
  const [installed, setInstalled] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches);
  useEffect(() => {
    const onPrompt = (e: Event) => { e.preventDefault(); setPrompt(e); };
    const onInstalled = () => setInstalled(true);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => { window.removeEventListener('beforeinstallprompt', onPrompt); window.removeEventListener('appinstalled', onInstalled); };
  }, []);
  return { prompt, installed, clear: () => setPrompt(null) };
}

export function Layout({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const { me, status } = useAuth();
  const { top, mine, profile, showCentral, showGestor } = useNav();
  const primeBadge = usePrimeBadge(profile === 'paciente' ? me?.user?.id : undefined);
  const online = useOnline();
  const loc = useLocation();
  const install = useInstall();
  const topActive = activeIndex(top, loc.pathname);
  const [howTo, setHowTo] = useState(false);
  const [update, setUpdate] = useState<ServiceWorkerRegistration | null>(null);
  const [unread, setUnread] = useState(0);
  useEffect(() => onUpdateAvailable(setUpdate) as any, []);
  useEffect(() => { if (!me?.user) resetHeaderAvatar(); }, [me?.user]);
  useEffect(() => {
    if (!me?.user) return;
    get<any>('/api/notifications').then((r) => setUnread(r.items.filter((n: any) => !n.read_at).length)).catch(() => {});
  }, [me?.user, loc.pathname]);
  useEffect(() => {
    // Âncoras (/#catalogo, /#sobre): rola até a seção depois que a página renderiza.
    if (loc.hash) {
      const id = decodeURIComponent(loc.hash.slice(1));
      const t = setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      return () => clearTimeout(t);
    }
    window.scrollTo(0, 0);
  }, [loc.pathname, loc.hash]);

  async function onInstall() {
    if (install.prompt) { install.prompt.prompt(); await install.prompt.userChoice.catch(() => null); install.clear(); }
    else setHowTo(true);
  }

  return (
    <>
      <a href="#conteudo" className="skip-link">Pular para o conteúdo</a>
      {!online && <div className="offline-banner" role="status">Você está sem conexão. Os dados de saúde não ficam salvos no aparelho; reconecte-se para continuar.</div>}
      {update && (
        <div className="update-banner" role="status">
          Nova versão do aplicativo disponível.
          <button className="btn sm deep" onClick={() => applyUpdate(update)}>Atualizar agora</button>
        </div>
      )}
      <div className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand" aria-label="ONEMA SAÚDE — início"><Logo height={44} /></Link>
          {profile === 'especialista' ? <span className="top-ident">ONEMA ONE</span> : primeBadge ? <span className="top-ident">PRIME</span> : null}
          <nav className="topnav" aria-label="Navegação principal">
            {top.map((n, i) => <Link key={n.to} to={n.to} className={i === topActive ? 'active' : undefined} aria-current={i === topActive ? 'page' : undefined}>{n.label}</Link>)}
            {mine.map((n) => <NavLink key={n.to} to={n.to} end={n.end}>{n.label}</NavLink>)}
            {showCentral && <NavLink to="/central" className="nav-central"><span className="nav-shield" aria-hidden><IconShield size={16} /></span>Central RT</NavLink>}
            {showGestor && <NavLink to="/admin" className="nav-central nav-gestor"><span className="nav-shield" aria-hidden><IconCog size={16} /></span>Painel Gestor</NavLink>}
          </nav>
          <div className="top-actions">
            {!install.installed && <button className="btn-install" onClick={onInstall} aria-label="Instalar o app"><IconDownload size={17} /> <span>Instalar</span></button>}
            {me?.user ? (
              <>
                <NavLink to="/avisos" className="icon-btn" aria-label={`Avisos${unread ? `: ${unread} não lidos` : ''}`}>
                  <IconBell />{unread > 0 && <span className="dot">{unread}</span>}
                </NavLink>
                <NavLink to="/conta" className="icon-btn" aria-label={`Minha conta (${me.user.name})`}><HeaderAvatar userId={me.user.id} source={me.user.roles.includes('ESPECIALISTA') ? 'specialist' : me.user.roles.includes('PACIENTE') ? 'me' : null} /></NavLink>
              </>
            ) : <Link to="/entrar" className="btn sm deep">Entrar</Link>}
          </div>
        </div>
        {showGestor && (
          <nav className="staff-strip" aria-label="Acesso da gestão">
            <NavLink to="/admin" className="gestor-flag"><span className="nav-shield" aria-hidden><IconCog size={15} /></span>Painel Gestor</NavLink>
          </nav>
        )}
      </div>
      <main id="conteudo" className={`page ${wide ? 'wide' : ''}`} tabIndex={-1}>
        {status && status.environment !== 'production' && (
          <div className="proto-banner">
            <p><strong>Versão de homologação · {status.environment === 'homologacao' ? 'HML' : 'teste'}.</strong> Atendimento, integrações e pagamentos simulados. Use apenas dados fictícios.</p>
            {showCentral && <Link to="/central" className="proto-rt"><span className="nav-shield" aria-hidden><IconShield size={16} /></span>Acesso interno RT</Link>}
          </div>
        )}
        {children}
      </main>
      <Footer />
      <BottomNav />
      <Kary />
      <Dialog open={howTo} title="Instalar o app ONEMA" onClose={() => setHowTo(false)}>
        <p><strong>Android (Chrome):</strong> abra o menu ⋮ e toque em “Instalar app” ou “Adicionar à tela inicial”.</p>
        <p><strong>iPhone (Safari):</strong> toque em Compartilhar e depois em “Adicionar à Tela de Início”.</p>
        <p><strong>Computador (Chrome/Edge):</strong> clique no ícone de instalação na barra de endereço.</p>
        <button className="btn deep" onClick={() => setHowTo(false)}>Entendi</button>
      </Dialog>
    </>
  );
}
