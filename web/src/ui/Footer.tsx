import { SEO_PAGES } from '../pages/public/seo-pages';
import { Link } from 'react-router-dom';
import { openKary } from './Kary';
import { Logo } from './Brand';
import { LegalLink } from './LegalDialog';

/** Rodapé institucional (modelo do site de referência do cliente). */
export function Footer() {
  return (
    <footer className="site-footer">
      <div className="footer-inner">
        <div className="footer-brand">
          <div className="footer-logo"><Logo height={58} /></div>
          <p>Cuidado coordenado. Tecnologia que acompanha. Enfermeiros especialistas.</p>
        </div>
        <nav aria-label="Navegação do rodapé">
          <h2>Navegação</h2>
          <Link to="/">Início</Link>
          <Link to="/#sobre">Sobre nós</Link>
          <Link to="/#catalogo">Catálogo</Link>
          <Link to="/prime">ONEMA PRIME</Link>
          <Link to="/especialista">Rede ONEMA ONE</Link>
        </nav>
        <nav aria-label="Atendimento em São Paulo">
          <h2>Atendimento</h2>
          {SEO_PAGES.map((p) => <Link key={p.slug} to={`/${p.slug}`}>{p.short}</Link>)}
        </nav>
        <nav aria-label="Institucional">
          <h2>Institucional</h2>
          <LegalLink kind="privacidade" className="linklike-light footer-link">Política de Privacidade</LegalLink>
          <LegalLink kind="termos" className="linklike-light footer-link">Termos de Uso</LegalLink>
          <LegalLink kind="lgpd" className="linklike-light footer-link">LGPD</LegalLink>
          <Link to="/plataforma#aplicativo">Aplicativo ONEMA</Link>
        </nav>
        <div>
          <h2>Fale com a ONEMA</h2>
          <a href="mailto:atendimento@onemasaude.com.br" className="footer-contact">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3.5 6.5l8.5 6 8.5-6" /></svg>
            atendimento@onemasaude.com.br
          </a>
          <button type="button" className="footer-contact linklike-light" onClick={openKary}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M4 5h16v11H9l-5 4z" /></svg>
            Enviar mensagem
          </button>
          <p>São Paulo — SP</p>
          <p>© {new Date().getFullYear()} ONEMA SAÚDE. Todos os direitos reservados.</p>
        </div>
      </div>
    </footer>
  );
}
