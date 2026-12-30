import { useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Layout, useProfile } from './Layout';
import { useAuth, type Role } from './lib/auth';
import { Loading } from './ui/ui';
import { ForgotPage, LoginPage, RegisterPage, ResetPage } from './pages/auth/AuthPages';
import { MfaPage } from './pages/auth/MfaPage';
import { AccountPage } from './pages/common/AccountPage';
import { NotificationsPage } from './pages/common/NotificationsPage';
import { NotFound, OfflineAware } from './pages/common/Misc';
import { VerifyCertificatePage } from './pages/common/VerifyCertificatePage';
import { AcademyHome } from './pages/academy/AcademyHome';
import { CoursePage } from './pages/academy/CoursePage';
import { LessonPage } from './pages/academy/LessonPage';
import { ActivityPage } from './pages/academy/ActivityPage';
import { AssessmentPage } from './pages/academy/AssessmentPage';
import { HistoryPage } from './pages/academy/HistoryPage';
import { CertificatesPage } from './pages/academy/CertificatesPage';
import { HubPage } from './pages/prime/HubPage';
import { PrimeOfferPage } from './pages/prime/PrimeOfferPage';
import { PrimeSubscribePage } from './pages/prime/PrimeSubscribePage';
import { PrimeCenterPage } from './pages/prime/PrimeCenterPage';
import { PreferencesPage } from './pages/prime/PreferencesPage';
import { SharePage } from './pages/prime/SharePage';
import { InvitesPage, SupportViewPage } from './pages/prime/InvitesPage';
import { AdminRoutes } from './pages/admin/AdminRoutes';
import { HomePage } from './pages/public/HomePage';
import { PlatformPage } from './pages/public/PlatformPage';
import { SpecialistPage } from './pages/public/SpecialistPage';
import { ApplicationPage } from './pages/public/ApplicationPage';
import { PartnerTermPage } from './pages/care/PartnerTerm';
import { ServicePage } from './pages/public/ServicePage';
import { VisitPage } from './pages/care/VisitPage';
import { RequestFlow } from './pages/care/RequestFlow';
import { MyOrdersPage, RequestDetailPage } from './pages/care/OrdersPages';
import { CentralPage } from './pages/central/CentralPage';
import { Splash } from './ui/Splash';
import { OfferCall } from './ui/OfferCall';
import { InstitutionalPage } from './pages/public/InstitutionalPage';
import { ReportSharesPage, WalletPage } from './pages/care/WalletPage';
import { DocumentPage } from './pages/carteira/CourtesyDocument';
import { ReportPage } from './pages/public/ReportPage';
import { SeoLandingPage } from './pages/public/SeoLandingPage';
import { SEO_PAGES } from './pages/public/seo-pages';
import { MyPayoutsPage } from './pages/care/MyPayoutsPage';
import { SpecialistReviewsPage } from './pages/care/SpecialistPanel';
import { PopsLibraryPage } from './pages/pops/PopsPages';
import { MyFollowupPage, SpecialistLifeScorePage } from './pages/lifescore/LifeScorePages';
import { CoverageGate } from './ui/CoverageGate';
import { OfflineBanner } from './ui/OfflineBanner';
import { WellbeingPage } from './pages/public/WellbeingPage';
import { PatientHome } from './pages/care/PatientHome';
import { MyVisitsPage, SpecialistAgendaPage, SpecialistDashboardPage, SpecialistHome } from './pages/care/SpecialistScreens';
import { PatientTeleEpisodePage, PatientTeleListPage, SpecialistTeleEpisodePage, SpecialistTeleListPage } from './pages/tele/TelePages';

function RequireAuth({ children, roles }: { children: ReactNode; roles?: Role[] }) {
  const { me, loading, error, has } = useAuth();
  const loc = useLocation();
  if (loading) return <main className="page"><Loading /></main>;
  if (error && !me) return <main className="page"><OfflineAware message={error} /></main>;
  if (!me?.user) return <Navigate to={`/entrar?voltar=${encodeURIComponent(loc.pathname + loc.search + loc.hash)}`} replace />;
  if (roles && !has(...roles)) {
    return <Layout><div className="surface state"><h2>Acesso não permitido</h2><p>Seu perfil não tem acesso a esta área.</p></div></Layout>;
  }
  return <Layout>{children}</Layout>;
}

/** Destino após o login sem ?voltar= (Ajustes de Telas 29/11/2026): paciente em Minha Saúde, especialista em Meu Painel. */
function RoleHome() {
  const { me, loading, has, isAdmin } = useAuth();
  if (loading) return <main className="page"><Loading /></main>;
  if (!me?.user) return <Navigate to="/entrar" replace />;
  if (has('PACIENTE')) return <Navigate to="/minha-onema" replace />;
  // Candidata ONEMA ONE (08/12/2026): com candidatura a completar ou corrigir, retoma direto o cadastro.
  if (has('ESPECIALISTA')) {
    const st = me.user.specialist;
    const resume = st && !st.active && !me.user.academyEligible && ['CADASTRO_INCOMPLETO', 'CORRECAO_SOLICITADA'].includes(st.state);
    return <Navigate to={resume ? '/especialista/candidatura' : '/especialista/painel'} replace />;
  }
  if (has('OPERADOR_CENTRAL', 'ADMIN_PRIME', 'FINANCEIRO', 'AVALIADOR_RT', 'AUDITOR')) return <Navigate to="/central" replace />;
  if (isAdmin) return <Navigate to="/admin" replace />;
  return <Navigate to="/conta" replace />;
}

/** Rota pedida na abertura do app (antes de qualquer navegação interna). */
const LAUNCH_PATH = typeof window !== 'undefined' ? window.location.pathname + window.location.search + window.location.hash : '';
let launchHandled = false;
const ENTRY: Record<string, string | null> = { visitante: '/bem-estar', paciente: '/minha-onema', especialista: '/especialista/painel', equipe: null };

/**
 * Início por perfil. Na abertura do app instalado (PWA) sem destino solicitado, entra na tela do perfil
 * (visitante → Bem-estar; paciente → Minha Saúde; especialista → Meu Painel). Links diretos e o toque em Início
 * não são redirecionados. No navegador, "/" continua sendo a página inicial.
 */
function HomeSwitch() {
  const { loading } = useAuth();
  const profile = useProfile();
  if (loading) return <Loading />;
  if (!launchHandled) {
    launchHandled = true;
    const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true);
    const entry = ENTRY[profile];
    if (standalone && LAUNCH_PATH === '/' && entry) return <Navigate to={entry} replace />;
  }
  if (profile === 'paciente') return <PatientHome />;
  if (profile === 'especialista') return <SpecialistHome />;
  return <HomePage />;
}

/** Link de indicação (?indicacao=CÓDIGO): guardado no aparelho até o cadastro. */
function useReferralCapture() {
  const loc = useLocation();
  useEffect(() => {
    const code = new URLSearchParams(loc.search).get('indicacao');
    if (code && /^[A-Za-z0-9]{6,12}$/.test(code)) { try { localStorage.setItem('onema.indicacao', code.toUpperCase()); } catch { /* sem armazenamento */ } }
  }, [loc.search]);
}

export default function App() {
  useReferralCapture();
  return (
    <>
    <Splash />
    <OfflineBanner />
    <OfferCall />
    <Routes>
      <Route path="/" element={<Layout><HomeSwitch /></Layout>} />
      <Route path="/bem-estar" element={<Layout><WellbeingPage /></Layout>} />
      <Route path="/inicio" element={<RoleHome />} />
      <Route path="/plataforma" element={<Layout><PlatformPage /></Layout>} />
      <Route path="/especialista" element={<Layout><SpecialistPage /></Layout>} />
      <Route path="/especialista/atendimentos/:id" element={<RequireAuth roles={['ESPECIALISTA']}><VisitPage /></RequireAuth>} />
      <Route path="/especialista/atendimentos/:id/lifescore" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistLifeScorePage /></RequireAuth>} />
      <Route path="/acompanhamento" element={<RequireAuth roles={['PACIENTE']}><MyFollowupPage /></RequireAuth>} />
      <Route path="/pops" element={<RequireAuth roles={['ESPECIALISTA', 'AVALIADOR_RT']}><PopsLibraryPage /></RequireAuth>} />
      <Route path="/especialista/painel" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistDashboardPage /></RequireAuth>} />
      <Route path="/especialista/agenda" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistAgendaPage /></RequireAuth>} />
      <Route path="/especialista/atendimentos" element={<RequireAuth roles={['ESPECIALISTA']}><MyVisitsPage /></RequireAuth>} />
      <Route path="/especialista/avaliacoes" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistReviewsPage /></RequireAuth>} />
      <Route path="/especialista/repasses" element={<RequireAuth roles={['ESPECIALISTA']}><MyPayoutsPage /></RequireAuth>} />
      <Route path="/especialista/candidatura" element={<RequireAuth><ApplicationPage /></RequireAuth>} />
      <Route path="/especialista/termo" element={<RequireAuth><PartnerTermPage /></RequireAuth>} />
      <Route path="/cuidados/:key" element={<Layout><ServicePage /></Layout>} />
      {SEO_PAGES.map((p) => <Route key={p.slug} path={`/${p.slug}`} element={<Layout><SeoLandingPage page={p} /></Layout>} />)}
      <Route path="/solicitar" element={<Layout><CoverageGate><RequestFlow /></CoverageGate></Layout>} />
      <Route path="/solicitacoes/:id" element={<RequireAuth roles={['PACIENTE']}><RequestDetailPage /></RequireAuth>} />
      <Route path="/central" element={<RequireAuth roles={['OPERADOR_CENTRAL', 'ADMIN_PRIME', 'FINANCEIRO', 'AVALIADOR_RT', 'AUDITOR']}><CentralPage /></RequireAuth>} />
      <Route path="/entrar" element={<LoginPage />} />
      <Route path="/cadastro" element={<RegisterPage />} />
      <Route path="/esqueci-senha" element={<ForgotPage />} />
      <Route path="/redefinir-senha" element={<ResetPage />} />
      <Route path="/verificar/:code" element={<VerifyCertificatePage />} />
      <Route path="/verificar" element={<VerifyCertificatePage />} />
      <Route path="/relatorio/:token" element={<ReportPage />} />
      <Route path="/mfa" element={<RequireAuth><MfaPage /></RequireAuth>} />

      <Route path="/avisos" element={<RequireAuth><NotificationsPage /></RequireAuth>} />
      <Route path="/conta" element={<RequireAuth><AccountPage /></RequireAuth>} />

      <Route path="/minha-onema" element={<RequireAuth roles={['PACIENTE']}><HubPage /></RequireAuth>} />
      <Route path="/prime" element={<Layout><PrimeOfferPage /></Layout>} />
      <Route path="/prime/adesao" element={<RequireAuth roles={['PACIENTE']}><PrimeSubscribePage /></RequireAuth>} />
      <Route path="/prime/assinatura" element={<RequireAuth roles={['PACIENTE']}><PrimeCenterPage /></RequireAuth>} />
      <Route path="/prime/preferencias" element={<RequireAuth roles={['PACIENTE']}><PreferencesPage /></RequireAuth>} />
      <Route path="/prime/responsavel" element={<RequireAuth roles={['PACIENTE']}><SharePage /></RequireAuth>} />
      <Route path="/servicos" element={<RequireAuth roles={['PACIENTE']}><MyOrdersPage /></RequireAuth>} />
      <Route path="/convites" element={<RequireAuth><InvitesPage /></RequireAuth>} />
      <Route path="/apoio/:grantId" element={<RequireAuth><SupportViewPage /></RequireAuth>} />

      <Route path="/academy" element={<RequireAuth roles={['ESPECIALISTA']}><AcademyHome /></RequireAuth>} />
      <Route path="/academy/cursos/:code" element={<RequireAuth roles={['ESPECIALISTA']}><CoursePage /></RequireAuth>} />
      <Route path="/academy/cursos/:code/atividade" element={<RequireAuth roles={['ESPECIALISTA']}><ActivityPage /></RequireAuth>} />
      <Route path="/academy/aulas/:code" element={<RequireAuth roles={['ESPECIALISTA']}><LessonPage /></RequireAuth>} />
      <Route path="/academy/avaliacoes/:attemptId" element={<RequireAuth roles={['ESPECIALISTA']}><AssessmentPage /></RequireAuth>} />
      <Route path="/academy/historico" element={<RequireAuth roles={['ESPECIALISTA']}><HistoryPage /></RequireAuth>} />
      <Route path="/academy/certificados" element={<RequireAuth roles={['ESPECIALISTA']}><CertificatesPage /></RequireAuth>} />

      <Route path="/admin/*" element={<RequireAuth roles={['SUPORTE_ACADEMY', 'GESTOR_CONTEUDO', 'AVALIADOR_RT', 'ADMIN_ACADEMY', 'CREDENCIAMENTO', 'FINANCEIRO', 'AUDITOR', 'OPERADOR_CENTRAL', 'ADMIN_PRIME']}><AdminRoutes /></RequireAuth>} />
      <Route path="/institucional/:slug" element={<Layout><InstitutionalPage /></Layout>} />
      <Route path="/politica-de-privacidade" element={<Navigate to="/institucional/privacidade" replace />} />
      <Route path="/termos-de-uso" element={<Navigate to="/institucional/termos" replace />} />
      <Route path="/telenfermagem" element={<RequireAuth roles={['PACIENTE']}><PatientTeleListPage /></RequireAuth>} />
      <Route path="/telenfermagem/:id" element={<RequireAuth roles={['PACIENTE']}><PatientTeleEpisodePage /></RequireAuth>} />
      <Route path="/especialista/telenfermagem" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistTeleListPage /></RequireAuth>} />
      <Route path="/especialista/telenfermagem/:id" element={<RequireAuth roles={['ESPECIALISTA']}><SpecialistTeleEpisodePage /></RequireAuth>} />
      <Route path="/carteira" element={<RequireAuth roles={['PACIENTE']}><WalletPage /></RequireAuth>} />
      <Route path="/carteira/compartilhamentos" element={<RequireAuth roles={['PACIENTE']}><ReportSharesPage /></RequireAuth>} />
      <Route path="/carteira/documentos/:id" element={<RequireAuth><DocumentPage /></RequireAuth>} />
      <Route path="*" element={<NotFound />} />
    </Routes>
    </>
  );
}
