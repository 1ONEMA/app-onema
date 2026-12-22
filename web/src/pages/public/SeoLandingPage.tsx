import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { IconArrowRight, IconCheck } from '../../ui/icons';
import { UrgentNote } from '../care/RequestFlow';
import { SEO_PAGES, type SeoPage } from './seo-pages';

const SITE = 'https://onemasaude.com.br';

/** Título, descrição e endereço canônico da página (o index.html aponta para a home). */
function useSeoHead(p: SeoPage) {
  useEffect(() => {
    const prev = { title: document.title, desc: document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '', canon: document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? '' };
    document.title = p.title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', p.description);
    document.querySelector('link[rel="canonical"]')?.setAttribute('href', `${SITE}/${p.slug}`);
    return () => {
      document.title = prev.title;
      document.querySelector('meta[name="description"]')?.setAttribute('content', prev.desc);
      document.querySelector('link[rel="canonical"]')?.setAttribute('href', prev.canon);
    };
  }, [p]);
}

/** Página de busca local (enfermagem domiciliar, curativos, pós-alta, on-line, Vila Mariana, idosos). */
export function SeoLandingPage({ page }: { page: SeoPage }) {
  useSeoHead(page);
  return (
    <div className="flow service-page">
      <div className="service-head single">
        <div>
          <div className="eyebrow-teal">ONEMA SAÚDE · Enfermagem</div>
          <h1 className="display-light">{page.h1}</h1>
          <p className="lead">{page.lead}</p>
        </div>
      </div>
      {page.sections.map((s) => (
        <section key={s.title} className="flow-card mt">
          <h2>{s.title}</h2>
          {s.items && <ul className="check-list">{s.items.map((x) => <li key={x}><IconCheck size={18} />{x}</li>)}</ul>}
          {s.text && <p>{s.text}</p>}
        </section>
      ))}
      <section className="flow-card mt">
        <h2>Solicite pelo site ou aplicativo</h2>
        <p>Entre ou crie sua conta e conte a necessidade. O orçamento completo aparece antes de qualquer pagamento.</p>
        <div className="row">
          <Link to={`/solicitar?necessidade=${page.need}`} className="btn green lg">Solicitar cuidado <IconArrowRight size={18} /></Link>
          {page.catalog && <Link to={`/cuidados/${page.catalog}`} className="btn outline lg">Ver serviços e orientações</Link>}
        </div>
      </section>
      <nav className="flow-card mt" aria-label="Outros cuidados ONEMA">
        <h2>Outros cuidados</h2>
        <ul className="list">{SEO_PAGES.filter((o) => o.slug !== page.slug).map((o) => <li key={o.slug}><Link to={`/${o.slug}`}>{o.short}</Link></li>)}</ul>
      </nav>
      <UrgentNote />
    </div>
  );
}
