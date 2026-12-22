/**
 * Gera HTML estático das páginas de busca local (web/dist/<slug>/index.html) a partir do index.html do build:
 * título, descrição, endereço canônico, Open Graph, dados estruturados e o conteúdo da página dentro do #root.
 * O Google lê o conteúdo sem depender de JavaScript; no navegador, o app assume a tela normalmente.
 * A Netlify serve arquivos existentes antes da regra de SPA (/* → /index.html).
 */
import fs from 'node:fs';
import path from 'node:path';
import { SEO_PAGES } from '../web/src/pages/public/seo-pages.ts';

const SITE = 'https://onemasaude.com.br';
const dist = path.resolve(import.meta.dirname, '../web/dist');
const base = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function setMeta(html: string, re: RegExp, value: string) {
  if (!re.test(html)) throw new Error(`meta ausente no index.html: ${re}`);
  return html.replace(re, (_m, a: string, b: string) => `${a}${esc(value)}${b}`);
}

for (const p of SEO_PAGES) {
  const url = `${SITE}/${p.slug}`;
  let html = base;
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(p.title)}</title>`);
  html = setMeta(html, /(<meta name="description" content=")[^"]*(")/, p.description);
  html = setMeta(html, /(<link rel="canonical" href=")[^"]*(")/, url);
  html = setMeta(html, /(<meta property="og:url" content=")[^"]*(")/, url);
  html = setMeta(html, /(<meta property="og:title" content=")[^"]*(")/, p.title);
  html = setMeta(html, /(<meta property="og:description" content=")[^"]*(")/, p.description);
  const ld = {
    '@context': 'https://schema.org', '@type': 'MedicalBusiness', name: 'ONEMA SAÚDE', url: SITE, logo: `${SITE}/icons/icon-512.png`,
    description: p.description, areaServed: [{ '@type': 'City', name: 'São Paulo' }, ...(p.slug.includes('vila-mariana') ? [{ '@type': 'Place', name: 'Vila Mariana, São Paulo' }] : [])],
  };
  html = html.replace('</head>', `    <script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>\n  </head>`);
  const body = [
    `<main class="seo-static"><h1>${esc(p.h1)}</h1><p>${esc(p.lead)}</p>`,
    ...p.sections.map((s) => `<section><h2>${esc(s.title)}</h2>${s.items ? `<ul>${s.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${s.text ? `<p>${esc(s.text)}</p>` : ''}</section>`),
    `<p><a href="/solicitar?necessidade=${p.need}">Solicitar cuidado</a>${p.catalog ? ` · <a href="/cuidados/${p.catalog}">Ver serviços e orientações</a>` : ''}</p>`,
    `<nav><h2>Outros cuidados</h2><ul>${SEO_PAGES.filter((o) => o.slug !== p.slug).map((o) => `<li><a href="/${o.slug}">${esc(o.short)}</a></li>`).join('')}</ul></nav></main>`,
  ].join('');
  if (!html.includes('<div id="root"></div>')) throw new Error('#root ausente no index.html');
  html = html.replace('<div id="root"></div>', `<div id="root">${body}</div>`);
  fs.mkdirSync(path.join(dist, p.slug), { recursive: true });
  fs.writeFileSync(path.join(dist, p.slug, 'index.html'), html);
}
console.log(`seo-prerender: ${SEO_PAGES.length} páginas geradas`);
