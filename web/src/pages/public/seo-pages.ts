/**
 * Páginas de busca local (Perfil da Empresa no Google + site): uma página por busca que a ONEMA quer atender.
 * Usadas pela tela do app (SeoLandingPage) e pelo HTML estático gerado no build (scripts/seo-prerender.ts),
 * para o Google ler o conteúdo sem depender de JavaScript. Sem preços e sem promessas de resultado.
 */
export interface SeoPage {
  slug: string;
  /** Título da aba/resultado do Google (até ~60 caracteres). */
  title: string;
  /** Descrição do resultado do Google (até ~155 caracteres). */
  description: string;
  h1: string;
  lead: string;
  sections: { title: string; items?: string[]; text?: string }[];
  /** Necessidade do catálogo para o botão "Solicitar". */
  need: string;
  /** Página "Saiba mais" do catálogo, quando houver. */
  catalog?: string;
  /** Rótulo curto (rodapé e links entre páginas). */
  short: string;
}

const HOW = {
  title: 'Como funciona',
  items: [
    'Você cria sua conta e conta a necessidade pelo site ou aplicativo.',
    'A ONEMA analisa o pedido e apresenta o orçamento completo antes de qualquer pagamento.',
    'Um enfermeiro credenciado da rede ONEMA ONE realiza o atendimento.',
    'A evolução de enfermagem fica registrada na Carteira Digital ONEMA, para paciente e família acompanharem.',
  ],
};
const COORD = 'Todo o cuidado é coordenado por enfermeiro responsável técnico e registrado no aplicativo ONEMA. O atendimento acontece após análise da necessidade, das condições do paciente, da disponibilidade profissional e da região.';

export const SEO_PAGES: SeoPage[] = [
  {
    slug: 'enfermeiro-domiciliar-sao-paulo',
    short: 'Enfermeiro domiciliar em São Paulo',
    title: 'Enfermeiro domiciliar em São Paulo · ONEMA SAÚDE',
    description: 'Enfermagem domiciliar em São Paulo com enfermeiros credenciados: curativos, medicamentos, pós-alta e acompanhamento de idosos. Solicite pelo app.',
    h1: 'Enfermeiro domiciliar em São Paulo',
    lead: 'A ONEMA SAÚDE leva enfermeiros credenciados até a casa do paciente na cidade de São Paulo, com cuidado coordenado e registrado no aplicativo.',
    sections: [
      { title: 'Cuidados realizados em casa', items: ['Avaliação de enfermagem', 'Curativos simples e complexos', 'Administração de medicamentos com prescrição médica', 'Sondas e cateteres', 'Cuidados pós-alta hospitalar e pós-operatório', 'Acompanhamento de diabetes e hipertensão'] },
      HOW,
      { title: 'Cuidado coordenado', text: COORD },
    ],
    need: 'AVALIACAO', catalog: 'avaliacao',
  },
  {
    slug: 'consulta-de-enfermagem-online',
    short: 'Consulta de enfermagem on-line',
    title: 'Consulta de enfermagem on-line · ONEMA SAÚDE',
    description: 'Orientação e consulta de enfermagem on-line por vídeo, com registro no aplicativo ONEMA e continuidade do cuidado. Atendimento sem gravação.',
    h1: 'Consulta de enfermagem on-line',
    lead: 'Orientação de enfermagem por vídeo, dentro do aplicativo ONEMA, para tirar dúvidas, acompanhar sinais e organizar os próximos passos do cuidado.',
    sections: [
      { title: 'Para quem é', items: ['Dúvidas sobre curativos, medicamentos em uso e cuidados em casa', 'Acompanhamento de doenças crônicas, como diabetes e hipertensão', 'Familiares que cuidam de idosos e precisam de orientação', 'Continuidade do cuidado depois de um atendimento presencial'] },
      { title: 'Como é o atendimento', items: ['Videochamada pelo próprio aplicativo, sem gravação', 'Registro assinado pela enfermeira na Carteira Digital ONEMA', 'Orientação sobre sinais de atenção e quando procurar atendimento presencial'] },
      { title: 'Importante', text: 'A consulta de enfermagem on-line não substitui atendimento médico nem atendimento de urgência. Em emergência, ligue 192 (SAMU).' },
    ],
    need: 'MONITORAMENTO', catalog: 'monitoramento',
  },
  {
    slug: 'curativos-domiciliares',
    short: 'Curativos domiciliares',
    title: 'Curativos domiciliares em São Paulo · ONEMA SAÚDE',
    description: 'Curativo simples e complexo em casa, com enfermeiro credenciado, avaliação da ferida e orientação. Atendimento domiciliar em São Paulo.',
    h1: 'Curativos domiciliares em São Paulo',
    lead: 'Avaliação e cuidado profissional da ferida na casa do paciente, com orientação para favorecer uma evolução segura.',
    sections: [
      { title: 'O que pode ser solicitado', items: ['Curativo simples', 'Curativo complexo', 'Pacote de sessões de curativo', 'Avaliação da ferida e orientação ao paciente e à família'] },
      { title: 'Antes do atendimento', items: ['Informe há quanto tempo existe a ferida e se já há orientação médica.', 'Diga se você já tem materiais (gazes, soro, coberturas): isso entra no orçamento.'] },
      HOW,
    ],
    need: 'CURATIVOS', catalog: 'curativos',
  },
  {
    slug: 'cuidados-de-enfermagem-pos-alta',
    short: 'Cuidados de enfermagem pós-alta',
    title: 'Cuidados de enfermagem pós-alta · ONEMA SAÚDE',
    description: 'Enfermagem pós-alta hospitalar em casa: transição do hospital para o domicílio, orientações e acompanhamento por 7, 14 ou 30 dias em São Paulo.',
    h1: 'Cuidados de enfermagem pós-alta',
    lead: 'Apoio profissional para organizar a volta do hospital para casa e acompanhar os primeiros dias com segurança.',
    sections: [
      { title: 'Como ajudamos', items: ['Atendimento de pós-alta avulso', 'Pacotes de acompanhamento de 7, 14 ou 30 dias, presenciais e remotos', 'Orientação sobre medicamentos, curativos e sinais de atenção', 'Registro de cada atendimento na Carteira Digital ONEMA'] },
      { title: 'Tenha em mãos', items: ['O resumo de alta e as orientações do hospital.', 'As receitas e a lista de medicamentos em uso.'] },
      HOW,
    ],
    need: 'POS_ALTA', catalog: 'pos_alta',
  },
  {
    slug: 'enfermeiro-domiciliar-vila-mariana',
    short: 'Enfermeiro domiciliar na Vila Mariana',
    title: 'Enfermeiro domiciliar na Vila Mariana · ONEMA SAÚDE',
    description: 'Enfermagem domiciliar na Vila Mariana, São Paulo: curativos, medicamentos, pós-alta e acompanhamento com enfermeiros credenciados ONEMA.',
    h1: 'Enfermeiro domiciliar na Vila Mariana',
    lead: 'Atendimento de enfermagem na casa do paciente na Vila Mariana e região, com enfermeiros credenciados e cuidado registrado no aplicativo ONEMA.',
    sections: [
      { title: 'Cuidados disponíveis', items: ['Avaliação de enfermagem', 'Curativos domiciliares', 'Administração de medicamentos com prescrição médica', 'Cuidados pós-alta e pós-operatório', 'Acompanhamento de idosos e de doenças crônicas'] },
      HOW,
      { title: 'Área de atendimento', text: 'Ao solicitar, informe o CEP: o aplicativo confirma se o endereço está na área atendida antes de seguir com o pedido.' },
    ],
    need: 'AVALIACAO', catalog: 'avaliacao',
  },
  {
    slug: 'cuidados-com-idosos',
    short: 'Cuidados de familiares idosos',
    title: 'Orientação para cuidados de familiares idosos · ONEMA SAÚDE',
    description: 'Orientação de enfermagem para quem cuida de familiares idosos: avaliação em casa, acompanhamento remoto e registro do cuidado no app ONEMA.',
    h1: 'Orientação para cuidados de familiares idosos',
    lead: 'Apoio de enfermagem para a família organizar o cuidado do idoso em casa, com avaliação profissional, orientação e acompanhamento.',
    sections: [
      { title: 'Como a ONEMA ajuda', items: ['Avaliação de enfermagem em casa para entender necessidades e riscos', 'Orientação on-line para dúvidas do dia a dia', 'Acompanhamento de diabetes, hipertensão e medicamentos em uso', 'Com o ONEMA PRIME, um familiar autorizado pelo paciente pode acompanhar os registros'] },
      HOW,
      { title: 'Cuidado coordenado', text: COORD },
    ],
    need: 'AVALIACAO', catalog: 'avaliacao',
  },
];

export const seoPage = (slug: string) => SEO_PAGES.find((p) => p.slug === slug) ?? null;
