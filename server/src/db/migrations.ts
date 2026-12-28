/* Migrations PostgreSQL (embutidas para empacotamento nas Netlify Functions). Somente aditivas. */
export const MIGRATIONS: { name: string; sql: string }[] = [
  { name: '001_core', sql: `
CREATE OR REPLACE FUNCTION onema_forbid() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN RAISE EXCEPTION '%', TG_ARGV[0] USING ERRCODE = 'P0001'; END $fn$;

-- 001_core: identidade, sessões, auditoria, idempotência, avisos in-app
-- Timestamps em UTC (ISO-8601). IDs opacos (UUID v4).

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  academy_eligible INTEGER NOT NULL DEFAULT 0 CHECK (academy_eligible IN (0,1)),
  mfa_secret TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mfa_enabled IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_roles (
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN (
    'PACIENTE','ESPECIALISTA','SUPORTE_ACADEMY','GESTOR_CONTEUDO','AVALIADOR_RT',
    'ADMIN_ACADEMY','CREDENCIAMENTO','FINANCEIRO','AUDITOR','OPERADOR_CENTRAL','ADMIN_PRIME')),
  granted_by TEXT,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, role)
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  mfa_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Fila de saída de mensagens. Sem provedor configurado, as mensagens ficam com
-- status NAO_ENVIADO_SEM_PROVEDOR (nunca são apresentadas como enviadas).
CREATE TABLE outbox_messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL,
  recipient_user_id TEXT,
  recipient_address TEXT,
  template TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Avisos in-app (canal "Aplicativo") gerados por eventos reais.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('ESSENCIAL','LEMBRETE','RESUMO','OFERTA')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX idx_notifications_user ON notifications(user_id, created_at);

CREATE TABLE idempotency_keys (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  route TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER,
  response_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

-- Trilha append-only. UPDATE e DELETE são bloqueados por trigger (ACA-T028).
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  actor_id TEXT,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  before_hash TEXT,
  after_hash TEXT,
  correlation_id TEXT,
  meta_json TEXT,
  occurred_at TEXT NOT NULL
);
CREATE INDEX idx_audit_subject ON audit_events(subject_type, subject_id);
CREATE INDEX idx_audit_actor ON audit_events(actor_id);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events FOR EACH ROW EXECUTE FUNCTION onema_forbid('audit_events is append-only');
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION onema_forbid('audit_events is append-only');

CREATE TABLE support_tickets (
  id TEXT PRIMARY KEY,
  subject_user_id TEXT NOT NULL REFERENCES users(id),
  opened_by TEXT NOT NULL REFERENCES users(id),
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ABERTO' CHECK (status IN ('ABERTO','ENCERRADO')),
  created_at TEXT NOT NULL,
  closed_at TEXT
);

-- Limite de requisições compartilhado entre instâncias (funções serverless)
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start BIGINT NOT NULL,
  count INTEGER NOT NULL
);
` },
  { name: '002_academy', sql: `
-- 002_academy: ONEMA Academy (Documento Mestre de Transferência Técnica v1.0, seções 5-11)
-- Domínio educacional do parceiro. Nenhuma tabela aqui referencia paciente,
-- prontuário ou Carteira Digital (segregação - ACA-T003/ACA-T038).

CREATE TABLE academy_courses (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,              -- C01..C04
  sort_order INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  current_version_id TEXT,                -- versão PUBLICADA vigente para novas vinculações
  created_at TEXT NOT NULL
);

CREATE TABLE academy_course_versions (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES academy_courses(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  objectives TEXT,
  -- 1 = obrigatória, 0 = não obrigatória, NULL = pendente de definição
  activity_required INTEGER CHECK (activity_required IN (0,1)),
  workload_text TEXT,                     -- carga horária: NULL = [VALIDAR] (P-005)
  source_note TEXT,
  state TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','IN_REVIEW','APPROVED','PUBLISHED','ARCHIVED')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  submitted_at TEXT,
  approved_by TEXT,
  approved_at TEXT,
  published_at TEXT,
  content_hash TEXT,
  UNIQUE (course_id, version)
);

CREATE TABLE academy_media_assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('VIDEO','AUDIO','CAPTION','TRANSCRIPT','IMAGE')),
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','APPROVED','BLOCKED')),
  created_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE academy_lessons (
  id TEXT PRIMARY KEY,
  course_version_id TEXT NOT NULL REFERENCES academy_course_versions(id),
  code TEXT NOT NULL,                     -- C01-A01 ...
  sort_order INTEGER NOT NULL,
  required INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  body TEXT,                              -- NULL = conteúdo pendente
  video_asset_id TEXT REFERENCES academy_media_assets(id),
  caption_asset_id TEXT REFERENCES academy_media_assets(id),
  transcript_asset_id TEXT REFERENCES academy_media_assets(id),
  completion_min_percent INTEGER CHECK (completion_min_percent BETWEEN 1 AND 100),
  UNIQUE (course_version_id, code)
);

CREATE TABLE academy_activities (
  id TEXT PRIMARY KEY,
  course_version_id TEXT NOT NULL REFERENCES academy_course_versions(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  intro TEXT,
  required_correct INTEGER,               -- C01: 6 (seis decisões corretas após revisão)
  source_note TEXT,
  state TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','APPROVED','RETIRED')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  UNIQUE (course_version_id, version)
);

CREATE TABLE academy_activity_steps (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES academy_activities(id),
  sort_order INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  options_json TEXT NOT NULL              -- [{id,text,correct,feedback}] - "correct" nunca vai ao cliente
);

CREATE TABLE academy_assessments (
  id TEXT PRIMARY KEY,
  course_version_id TEXT NOT NULL REFERENCES academy_course_versions(id),
  version INTEGER NOT NULL,
  question_count INTEGER,                 -- NULL = pendente
  pass_min_correct INTEGER,               -- NULL = pendente
  max_attempts INTEGER,                   -- NULL = pendente (C04: P-002)
  critical_gate INTEGER NOT NULL DEFAULT 0, -- 1 = questões críticas são gate independente da nota
  source_note TEXT,
  state TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','APPROVED','RETIRED')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  UNIQUE (course_version_id, version)
);

CREATE TABLE academy_questions (
  id TEXT PRIMARY KEY,                    -- questionVersionId
  assessment_id TEXT NOT NULL REFERENCES academy_assessments(id),
  position INTEGER NOT NULL,              -- número da questão (ex.: C04 críticas 03,06,08,10)
  critical INTEGER NOT NULL DEFAULT 0,
  stem TEXT NOT NULL,
  options_json TEXT NOT NULL,             -- [{id,text}]
  correct_option_id TEXT NOT NULL,        -- gabarito restrito: nunca exposto ao especialista
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (assessment_id, position)
);

CREATE TABLE academy_certificate_templates (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE,
  heading TEXT NOT NULL,
  declaration TEXT NOT NULL,
  signatories_json TEXT NOT NULL,         -- [{name, role}]
  state TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','APPROVED','RETIRED')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT
);

CREATE TABLE academy_enrollments (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES users(id),
  journey_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('NAO_INICIADA','EM_ANDAMENTO','CONCLUIDA','SUSPENSA','CANCELADA')),
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE UNIQUE INDEX uq_enrollment_active ON academy_enrollments(partner_id) WHERE state <> 'CANCELADA';

-- Vínculo matrícula x versão do curso (congelado na primeira vinculação - ACA-T007)
CREATE TABLE academy_enrollment_courses (
  enrollment_id TEXT NOT NULL REFERENCES academy_enrollments(id),
  course_id TEXT NOT NULL REFERENCES academy_courses(id),
  course_version_id TEXT NOT NULL REFERENCES academy_course_versions(id),
  bound_at TEXT NOT NULL,
  result TEXT CHECK (result IN ('APROVADO','REPROVADO')),
  result_at TEXT,
  result_attempt_id TEXT,
  PRIMARY KEY (enrollment_id, course_id)
);

CREATE TABLE academy_lesson_progress (
  id TEXT PRIMARY KEY,
  enrollment_id TEXT NOT NULL REFERENCES academy_enrollments(id),
  lesson_id TEXT NOT NULL REFERENCES academy_lessons(id),
  state TEXT NOT NULL CHECK (state IN ('NAO_INICIADA','EM_ANDAMENTO','CONCLUIDA')),
  percent INTEGER NOT NULL DEFAULT 0,
  last_position INTEGER NOT NULL DEFAULT 0,
  row_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (enrollment_id, lesson_id)
);

CREATE TABLE academy_activity_attempts (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES academy_activities(id),
  enrollment_id TEXT NOT NULL REFERENCES academy_enrollments(id),
  attempt_no INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('EM_ANDAMENTO','CONCLUIDA','ABANDONADA')),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (activity_id, enrollment_id, attempt_no)
);
CREATE UNIQUE INDEX uq_activity_open ON academy_activity_attempts(activity_id, enrollment_id) WHERE state = 'EM_ANDAMENTO';

CREATE TABLE academy_activity_decisions (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES academy_activity_attempts(id),
  step_id TEXT NOT NULL REFERENCES academy_activity_steps(id),
  option_id TEXT NOT NULL,
  correct INTEGER NOT NULL,
  decided_at TEXT NOT NULL
);

CREATE TABLE academy_assessment_attempts (
  id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL REFERENCES academy_assessments(id),
  enrollment_id TEXT NOT NULL REFERENCES academy_enrollments(id),
  attempt_no INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CRIADA','EM_ANDAMENTO','SUBMETIDA','APROVADA','REPROVADA','INVALIDADA')),
  question_order_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  correct_count INTEGER,
  critical_ok INTEGER,
  UNIQUE (assessment_id, enrollment_id, attempt_no)
);
CREATE UNIQUE INDEX uq_assessment_open ON academy_assessment_attempts(assessment_id, enrollment_id) WHERE state IN ('CRIADA','EM_ANDAMENTO');

CREATE TABLE academy_assessment_answers (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES academy_assessment_attempts(id),
  question_id TEXT NOT NULL REFERENCES academy_questions(id),
  option_id TEXT NOT NULL,
  correct INTEGER NOT NULL,
  UNIQUE (attempt_id, question_id)
);

CREATE TABLE academy_certificates (
  id TEXT PRIMARY KEY,
  enrollment_id TEXT NOT NULL UNIQUE REFERENCES academy_enrollments(id),
  public_code TEXT NOT NULL UNIQUE,
  template_id TEXT NOT NULL REFERENCES academy_certificate_templates(id),
  issued_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT
);
CREATE OR REPLACE FUNCTION onema_cert_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
     OR NEW.public_code IS DISTINCT FROM OLD.public_code OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id THEN
    RAISE EXCEPTION 'certificate evidence is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $fn$;
CREATE TRIGGER cert_immutable BEFORE UPDATE ON academy_certificates FOR EACH ROW EXECUTE FUNCTION onema_cert_immutable();
CREATE TRIGGER cert_no_delete BEFORE DELETE ON academy_certificates FOR EACH ROW EXECUTE FUNCTION onema_forbid('certificate evidence is immutable');

CREATE TABLE academy_certificate_verifications (
  id TEXT PRIMARY KEY,
  certificate_id TEXT,
  checked_at TEXT NOT NULL,
  result TEXT NOT NULL,
  request_fingerprint TEXT
);

CREATE TABLE academy_payment_orders (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BRL',
  status TEXT NOT NULL CHECK (status IN ('PENDENTE','PAGO','RECUSADO','CANCELADO','ESTORNADO')),
  provider TEXT NOT NULL,
  provider_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_academy_order_open ON academy_payment_orders(partner_id) WHERE status IN ('PENDENTE','PAGO');

CREATE TABLE academy_payment_events (
  id TEXT PRIMARY KEY,
  provider_event_id TEXT NOT NULL UNIQUE,  -- replay protection (ACA-T006)
  order_id TEXT NOT NULL REFERENCES academy_payment_orders(id),
  type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE partner_training_status (
  partner_id TEXT PRIMARY KEY REFERENCES users(id),
  journey_state TEXT NOT NULL,
  completed_at TEXT,
  credentialing_decision TEXT NOT NULL DEFAULT 'PENDENTE' CHECK (credentialing_decision IN ('PENDENTE','APTO','NAO_APTO')),
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  updated_at TEXT NOT NULL
);
` },
  { name: '003_prime', sql: `
-- 003_prime: ONEMA PRIME (Documento oficial de implantação v2.0 - decisão RT 28/09/2026)
-- Pagamentos exclusivamente simulados (SANDBOX) até liberação dos gates G6-G8.

CREATE TABLE prime_parameters (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE,
  monthly_price_cents INTEGER NOT NULL,
  discount_bps INTEGER NOT NULL,           -- 500 = 5%
  discount_cap_cents INTEGER NOT NULL,     -- 2000 = R$ 20,00
  uses_per_cycle INTEGER NOT NULL,         -- 1
  retry_max INTEGER NOT NULL,              -- 3
  retry_window_days INTEGER NOT NULL,      -- 7
  refund_withdrawal_days INTEGER NOT NULL, -- 7 (direito de arrependimento)
  source_note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE legal_texts (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,                      -- T1, T2, T3-*
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  rt_approved_at TEXT,
  legal_review TEXT NOT NULL DEFAULT 'PENDENTE' CHECK (legal_review IN ('PENDENTE','APROVADO')),
  created_at TEXT NOT NULL,
  UNIQUE (code, version)
);

CREATE TABLE provider_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  legal_name TEXT,
  cnpj TEXT,
  address TEXT,
  support_channel TEXT,
  validated INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT,
  updated_at TEXT
);

-- Catálogo ("Preços Oficiais v3" - não fornecido; gerenciado por ADMIN_PRIME).
CREATE TABLE catalog_items (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('SERVICO','PACOTE')),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  prime_eligible INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  valid_from TEXT,
  valid_to TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN (
    'ASSINATURA_SOLICITADA','ACTIVE','PAYMENT_PENDING','SUSPENDED',
    'CANCEL_SCHEDULED','CANCELLED','REFUND_PENDING','REFUNDED')),
  parameters_id TEXT NOT NULL REFERENCES prime_parameters(id),
  terms_text_id TEXT NOT NULL REFERENCES legal_texts(id),
  privacy_text_id TEXT NOT NULL REFERENCES legal_texts(id),
  acceptance_json TEXT NOT NULL,           -- prova do aceite: versões, hashes, data, origem
  payment_method TEXT NOT NULL,
  protocol TEXT NOT NULL UNIQUE,
  accepted_at TEXT NOT NULL,
  activated_at TEXT,
  current_cycle_id TEXT,
  cancel_requested_at TEXT,
  cancel_protocol TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_subscription_open ON subscriptions(patient_id)
  WHERE status IN ('ASSINATURA_SOLICITADA','ACTIVE','PAYMENT_PENDING','SUSPENDED','CANCEL_SCHEDULED');

CREATE TABLE subscription_cycles (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  cycle_no INTEGER NOT NULL,
  starts_at TEXT,
  ends_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PAID','FAILED','REFUNDED')),
  created_at TEXT NOT NULL,
  UNIQUE (subscription_id, cycle_no)
);

CREATE TABLE charges (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  cycle_id TEXT NOT NULL REFERENCES subscription_cycles(id),
  amount_cents INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','CONFIRMED','FAILED','REFUNDED')),
  provider TEXT NOT NULL,
  provider_ref TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE TABLE service_orders (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  catalog_item_id TEXT NOT NULL REFERENCES catalog_items(id),
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  full_price_cents INTEGER NOT NULL,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  final_price_cents INTEGER NOT NULL,
  payout_basis_cents INTEGER NOT NULL,     -- repasse calculado sobre o preço cheio
  no_discount_reason TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING_PAYMENT','PAID','FAILED','REFUNDED')),
  provider TEXT NOT NULL,
  provider_ref TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT
);

-- Lock de desconto: no máximo um RESERVED/USED por ciclo (A05 - concorrência)
CREATE TABLE discount_reservations (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  cycle_id TEXT NOT NULL REFERENCES subscription_cycles(id),
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED','USED','RELEASED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  release_reason TEXT
);
CREATE UNIQUE INDEX uq_discount_cycle ON discount_reservations(cycle_id) WHERE status IN ('RESERVED','USED');

CREATE TABLE refund_requests (
  id TEXT PRIMARY KEY,
  subscription_id TEXT REFERENCES subscriptions(id),
  charge_id TEXT REFERENCES charges(id),
  order_id TEXT REFERENCES service_orders(id),
  type TEXT NOT NULL CHECK (type IN ('ARREPENDIMENTO','ESTORNO')),
  reason TEXT,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('REFUND_PENDING','REFUNDED','REJECTED')),
  protocol TEXT NOT NULL UNIQUE,
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_result TEXT,
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT
);

-- Preferências: finalidade x canal (independentes, desativadas por padrão)
CREATE TABLE communication_preferences (
  patient_id TEXT NOT NULL REFERENCES users(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('LEMBRETES','RESUMO_MENSAL','OFERTAS')),
  enabled INTEGER NOT NULL DEFAULT 0,
  channel_app INTEGER NOT NULL DEFAULT 0,
  channel_email INTEGER NOT NULL DEFAULT 0,
  channel_whatsapp INTEGER NOT NULL DEFAULT 0,
  frequency TEXT,
  text_version TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (patient_id, purpose)
);

CREATE TABLE preference_events (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('OPT_IN','OPT_OUT','CHANGE')),
  purpose TEXT NOT NULL,
  channel TEXT,
  detail_json TEXT,
  source TEXT NOT NULL,
  text_version TEXT,
  occurred_at TEXT NOT NULL
);
CREATE TRIGGER pref_events_no_update BEFORE UPDATE ON preference_events FOR EACH ROW EXECUTE FUNCTION onema_forbid('preference_events is append-only');
CREATE TRIGGER pref_events_no_delete BEFORE DELETE ON preference_events FOR EACH ROW EXECUTE FUNCTION onema_forbid('preference_events is append-only');

-- Responsável principal (rede familiar autorizada)
CREATE TABLE share_grants (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  invitee_email TEXT NOT NULL CHECK (invitee_email = lower(invitee_email)),
  invitee_name TEXT NOT NULL,
  invitee_user_id TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('INVITED','ACCEPTED','VERIFIED','REVOKED','EXPIRED','REJECTED')),
  text_version TEXT NOT NULL,
  invited_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  verified_by TEXT,
  verified_at TEXT,
  verification_note TEXT,
  revoked_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_share_principal ON share_grants(patient_id) WHERE status IN ('INVITED','ACCEPTED','VERIFIED');

CREATE TABLE share_scopes (
  grant_id TEXT NOT NULL REFERENCES share_grants(id),
  scope TEXT NOT NULL CHECK (scope IN ('AGENDA','DOCUMENTOS','COBRANCAS')),
  granted_at TEXT,
  revoked_at TEXT,
  PRIMARY KEY (grant_id, scope)
);

CREATE TABLE share_access_log (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES share_grants(id),
  accessor_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('PERMITIDO','NEGADO')),
  accessed_at TEXT NOT NULL
);
CREATE TRIGGER share_log_no_update BEFORE UPDATE ON share_access_log FOR EACH ROW EXECUTE FUNCTION onema_forbid('share_access_log is append-only');
CREATE TRIGGER share_log_no_delete BEFORE DELETE ON share_access_log FOR EACH ROW EXECUTE FUNCTION onema_forbid('share_access_log is append-only');

-- Comprovantes/confirmações exibidos ao usuário (T3), com protocolo
CREATE TABLE prime_receipts (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  protocol TEXT,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
` },
  { name: '004_settings', sql: `
-- Segredos gerados na primeira inicialização quando não fornecidos por variável de ambiente
-- (assinatura de URLs de mídia e webhooks). Acesso restrito ao servidor; nunca expostos pela API.
CREATE TABLE system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);
` },
  { name: '005_media_chunks_user_deletion', sql: `
-- Envio de mídia em partes (limite de ~6 MB por requisição de Function) e exclusão de usuários.
ALTER TABLE academy_media_assets DROP CONSTRAINT IF EXISTS academy_media_assets_state_check;
ALTER TABLE academy_media_assets ADD CONSTRAINT academy_media_assets_state_check CHECK (state IN ('UPLOADING','PENDING','APPROVED','BLOCKED'));
ALTER TABLE academy_media_assets ALTER COLUMN size_bytes TYPE BIGINT;
ALTER TABLE academy_media_assets ADD COLUMN chunk_size INTEGER;
ALTER TABLE academy_media_assets ADD COLUMN chunk_count INTEGER;
CREATE TABLE academy_media_chunks (
  asset_id TEXT NOT NULL REFERENCES academy_media_assets(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (asset_id, n)
);
ALTER TABLE users ADD COLUMN deleted_at TEXT;
` },
  { name: '006_care_pricing', sql: `
-- 006: Precificação oficial (Comando RT 30/09/2026), jornada "Solicitar cuidado", eventos/repasses e avaliações.
-- Valores em centavos. Preço, repasse, composição e elegibilidade vivem em versões imutáveis;
-- o pedido guarda cópia dos valores aceitos (sem leitura retroativa).
ALTER TABLE catalog_items ADD COLUMN canonical_code TEXT;
ALTER TABLE catalog_items ADD COLUMN need TEXT;
ALTER TABLE catalog_items ADD COLUMN modality TEXT;
ALTER TABLE catalog_items ADD COLUMN summary TEXT;
ALTER TABLE catalog_items ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
-- Itens fictícios antigos (DEMO-*) saem de venda: o catálogo oficial passa a valer.
UPDATE catalog_items SET active = 0, updated_at = updated_at WHERE is_demo = 1;

CREATE TABLE catalog_item_versions (
  id TEXT PRIMARY KEY,
  catalog_item_id TEXT NOT NULL REFERENCES catalog_items(id),
  version INTEGER NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  payout_total_cents INTEGER NOT NULL CHECK (payout_total_cents >= 0),
  acts_total INTEGER NOT NULL CHECK (acts_total > 0),
  acts_label TEXT NOT NULL,
  prime_eligible INTEGER NOT NULL,
  period_days INTEGER,
  recurring TEXT CHECK (recurring IN ('MENSAL')),
  inclusions_json TEXT NOT NULL,
  exclusions_json TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (catalog_item_id, version)
);
CREATE TABLE catalog_item_components (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES catalog_item_versions(id),
  seq INTEGER NOT NULL,
  act_type TEXT NOT NULL,
  label TEXT NOT NULL,
  modality TEXT NOT NULL CHECK (modality IN ('PRESENCIAL','REMOTO')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_payout_cents INTEGER NOT NULL CHECK (unit_payout_cents >= 0),
  unit_labels_json TEXT,
  UNIQUE (version_id, seq)
);

CREATE TABLE care_requests (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL UNIQUE,
  requester_id TEXT NOT NULL REFERENCES users(id),
  need TEXT NOT NULL,
  item_code TEXT NOT NULL,
  info_text TEXT,
  materials TEXT NOT NULL CHECK (materials IN ('SIM','NAO','NAO_SEI')),
  materials_detail TEXT,
  materials_supply_requested INTEGER NOT NULL DEFAULT 0,
  patient_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  location TEXT NOT NULL,
  when_pref TEXT NOT NULL,
  when_date TEXT,
  notes TEXT,
  for_self INTEGER NOT NULL DEFAULT 1,
  responsible_authorized INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ORCADO','ORCAMENTO_PENDENTE','ACEITO','PEDIDO_GERADO','DESISTENCIA')),
  quote_version INTEGER NOT NULL DEFAULT 1,
  quote_json TEXT NOT NULL,
  quote_issued_at TEXT NOT NULL,
  accepted_version INTEGER,
  accepted_at TEXT,
  order_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_care_requests_requester ON care_requests(requester_id, created_at);

ALTER TABLE service_orders ADD COLUMN request_id TEXT REFERENCES care_requests(id);
ALTER TABLE service_orders ADD COLUMN version_id TEXT REFERENCES catalog_item_versions(id);
ALTER TABLE service_orders ADD COLUMN version_no INTEGER;
ALTER TABLE service_orders ADD COLUMN canonical_code TEXT;
ALTER TABLE service_orders ADD COLUMN billing_period TEXT;
ALTER TABLE service_orders ADD COLUMN payout_total_cents INTEGER;
ALTER TABLE service_orders ADD COLUMN acts_total INTEGER;
ALTER TABLE service_orders ADD COLUMN snapshot_json TEXT;
ALTER TABLE service_orders ADD COLUMN cycle_id TEXT;
ALTER TABLE service_orders ADD COLUMN refunded_at TEXT;
-- Mesma oferta mensal (CAT-08/PAC-05) não pode gerar dois pedidos no mesmo período para o mesmo paciente.
CREATE UNIQUE INDEX uq_order_canonical_period ON service_orders(patient_id, canonical_code, billing_period)
  WHERE billing_period IS NOT NULL AND status IN ('PENDING_PAYMENT','PAID');
-- Um pedido por solicitação em aberto/pago.
CREATE UNIQUE INDEX uq_order_request ON service_orders(request_id) WHERE request_id IS NOT NULL AND status IN ('PENDING_PAYMENT','PAID');

CREATE TABLE care_payment_events (
  id TEXT PRIMARY KEY,
  provider_event_id TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  type TEXT NOT NULL,
  applied INTEGER NOT NULL,
  received_at TEXT NOT NULL
);

-- Eventos filhos (atos) do pedido: quantidade finita, repasse por componente.
CREATE TABLE care_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  seq INTEGER NOT NULL,
  act_type TEXT NOT NULL,
  label TEXT NOT NULL,
  modality TEXT NOT NULL,
  unit_payout_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('AGUARDANDO_PAGAMENTO','DISPONIVEL','ACEITO','CONCLUIDO','CANCELADO')),
  specialist_id TEXT REFERENCES users(id),
  region TEXT,
  accepted_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (order_id, seq)
);
CREATE INDEX ix_care_events_status ON care_events(status);

-- Repasse reservado por evento: no máximo um por evento (sem pagar duas vezes).
CREATE TABLE payout_entries (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  event_id TEXT NOT NULL UNIQUE REFERENCES care_events(id),
  specialist_id TEXT REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVADO','A_LIQUIDAR','CANCELADO')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Avaliações por estrelas dos especialistas (separadas das notas da Academy).
CREATE TABLE specialist_reviews (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES care_events(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment TEXT,
  created_at TEXT NOT NULL
);
` },
  { name: '007_specialist_onboarding', sql: `
-- 007: Candidatura à rede ONEMA ONE (CPF, COREN, documentos) com análise humana pelo Credenciamento.
CREATE TABLE specialist_applications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  full_name TEXT NOT NULL,
  cpf TEXT NOT NULL,
  coren_number TEXT NOT NULL,
  coren_uf TEXT NOT NULL,
  phone TEXT NOT NULL,
  regions TEXT NOT NULL,
  needs_json TEXT NOT NULL,
  availability TEXT,
  status TEXT NOT NULL CHECK (status IN ('RASCUNHO','ENVIADA','PENDENCIA','APROVADA','RECUSADA')),
  submitted_at TEXT,
  decision_note TEXT,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_specialist_application_user ON specialist_applications(user_id);
CREATE TABLE specialist_documents (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES specialist_applications(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('IDENTIDADE','COREN','COMPROVANTE_ENDERECO','OUTRO')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
` },
  { name: '008_cafe_devocional', sql: `
-- 008: Café com a ONEMA — devocional diário. Biblioteca anual (day_key MM-DD) + publicações por data (publish_date).
CREATE TABLE devotionals (
  id TEXT PRIMARY KEY,
  day_key TEXT,
  publish_date TEXT,
  ref TEXT NOT NULL,
  verse TEXT NOT NULL,
  reflection TEXT NOT NULL,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((day_key IS NULL) <> (publish_date IS NULL))
);
CREATE UNIQUE INDEX uq_devotional_day ON devotionals(day_key);
CREATE UNIQUE INDEX uq_devotional_date ON devotionals(publish_date);
` },
  { name: '009_security_hardening', sql: `
-- 009: Defesa em profundidade (auditoria de segurança out/2026).
-- Funções de gatilho com search_path fixo (aviso 0011 do Supabase).
ALTER FUNCTION onema_forbid() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION onema_cert_immutable() SET search_path = pg_catalog, pg_temp;
-- RLS ligado em todas as tabelas do app, sem políticas: o papel dono (servidor da aplicação) segue operando;
-- qualquer outro papel do banco (ex.: anon/authenticated da API pública do Supabase) fica negado por padrão.
DO $rls$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $rls$;
` },
  { name: '010_cpf_criptografado', sql: `
-- 010: CPF da candidatura criptografado (AES-256-GCM) + hash para unicidade sem expor o número.
ALTER TABLE specialist_applications ADD COLUMN cpf_hash TEXT;
CREATE INDEX ix_specialist_application_cpf_hash ON specialist_applications(cpf_hash);
-- Último passo TOTP aceito (impede reutilizar o mesmo código de 2 fatores).
ALTER TABLE users ADD COLUMN mfa_last_step INTEGER;
` },
  { name: '011_asaas', sql: `
-- 011: Pagamentos reais pelo Asaas (cobrança hospedada + webhook). O CPF fica no Asaas, não na ONEMA.
ALTER TABLE users ADD COLUMN asaas_customer_id TEXT;
ALTER TABLE service_orders ADD COLUMN payment_url TEXT;
ALTER TABLE academy_payment_orders ADD COLUMN payment_url TEXT;
ALTER TABLE subscriptions ADD COLUMN provider_ref TEXT;
ALTER TABLE charges ADD COLUMN payment_url TEXT;
CREATE INDEX ix_service_orders_provider_ref ON service_orders(provider_ref);
CREATE INDEX ix_charges_provider_ref ON charges(provider_ref);
CREATE INDEX ix_subscriptions_provider_ref ON subscriptions(provider_ref);
-- Cada evento do Asaas é processado uma única vez (o Asaas reenvia em caso de falha).
CREATE TABLE asaas_webhook_events (
  event_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  payment_id TEXT,
  outcome TEXT NOT NULL,
  received_at TEXT NOT NULL
);
ALTER TABLE asaas_webhook_events ENABLE ROW LEVEL SECURITY;
` },
  { name: '012_visita_e_evolucao', sql: `
-- 012: Segurança da visita (código de início + localização opcional) e evolução de enfermagem organizada pela Kary.
ALTER TABLE care_events ADD COLUMN visit_code TEXT;
ALTER TABLE care_events ADD COLUMN started_at TEXT;
ALTER TABLE care_events ADD COLUMN start_lat REAL;
ALTER TABLE care_events ADD COLUMN start_lng REAL;
ALTER TABLE care_events ADD COLUMN start_accuracy_m INTEGER;
CREATE TABLE care_evolutions (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES care_events(id),
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  dictation TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL,
  ai_used INTEGER NOT NULL DEFAULT 0,
  ai_model TEXT,
  status TEXT NOT NULL CHECK (status IN ('RASCUNHO','ASSINADA')),
  signed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_care_evolutions_patient ON care_evolutions(patient_id, signed_at);
-- Evolução assinada é imutável (registro clínico).
CREATE OR REPLACE FUNCTION onema_evolution_locked() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.status = 'ASSINADA' THEN RAISE EXCEPTION 'signed evolution is immutable' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $fn$;
CREATE TRIGGER evolution_locked BEFORE UPDATE ON care_evolutions FOR EACH ROW EXECUTE FUNCTION onema_evolution_locked();
CREATE TRIGGER evolution_no_delete BEFORE DELETE ON care_evolutions FOR EACH ROW EXECUTE FUNCTION onema_forbid('evolution is immutable');
ALTER TABLE care_evolutions ENABLE ROW LEVEL SECURITY;
` },
  { name: '013_crescimento', sql: `
-- 013: Recomendação (NPS) após o atendimento e indicação entre pacientes.
CREATE TABLE nps_responses (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  event_id TEXT NOT NULL UNIQUE REFERENCES care_events(id),
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 10),
  created_at TEXT NOT NULL
);
ALTER TABLE nps_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ADD COLUMN referral_code TEXT;
ALTER TABLE users ADD COLUMN referred_by TEXT REFERENCES users(id);
CREATE UNIQUE INDEX uq_users_referral_code ON users(referral_code);
` },
  { name: '014_evolucao_assincrona', sql: `
-- 014: organização da evolução pela Kary em segundo plano (a tela acompanha o andamento).
ALTER TABLE care_evolutions ADD COLUMN ai_status TEXT;
ALTER TABLE care_evolutions ADD COLUMN ai_error TEXT;
ALTER TABLE care_evolutions ADD COLUMN ai_requested_at TEXT;
` },
  { name: '015_assinatura_paciente', sql: `
-- 015: o paciente/responsável assina o atendimento; só então a especialista conclui e o repasse começa.
ALTER TABLE care_events ADD COLUMN patient_signed_at TEXT;
ALTER TABLE care_events ADD COLUMN patient_signed_by TEXT REFERENCES users(id);
ALTER TABLE care_events ADD COLUMN patient_signature_name TEXT;
` },
  { name: '016_documentos_candidatura', sql: `
-- 016: candidatura com foto, identidade aberta (frente e verso), diploma frente/verso e certificados (vários).
ALTER TABLE specialist_documents DROP CONSTRAINT IF EXISTS specialist_documents_kind_check;
ALTER TABLE specialist_documents ADD CONSTRAINT specialist_documents_kind_check
  CHECK (kind IN ('FOTO','IDENTIDADE','COREN','DIPLOMA_FRENTE','DIPLOMA_VERSO','CERTIFICADO','COMPROVANTE_ENDERECO','OUTRO'));
` },
  { name: '017_compartilhar_relatorio', sql: `
-- 017: compartilhamento do relatório (evolução) pelo titular PRIME: link com validade, revogável e com acesso registrado.
CREATE TABLE report_shares (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  patient_id TEXT NOT NULL REFERENCES users(id),
  evolution_id TEXT NOT NULL REFERENCES care_evolutions(id),
  channel TEXT NOT NULL CHECK (channel IN ('WHATSAPP','EMAIL','LINK')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_access_at TEXT
);
CREATE INDEX ix_report_shares_patient ON report_shares(patient_id, created_at);
ALTER TABLE report_shares ENABLE ROW LEVEL SECURITY;
` },
  { name: '018_financeiro_repasses', sql: `
-- 018: Pacote financeiro Asaas (MVP v1.0): repasse por Pix externo após atendimento validado,
-- destino bancário verificado, reembolso com memória de cálculo, ocorrências (chargeback) e conciliação.
ALTER TABLE payout_entries DROP CONSTRAINT IF EXISTS payout_entries_status_check;
ALTER TABLE payout_entries ADD CONSTRAINT payout_entries_status_check CHECK (status IN (
  'RESERVADO','A_LIQUIDAR','VALIDADO','RECUSADO','PROGRAMADO','ENVIADO','CONFIRMADO','FALHA','SALDO_INSUFICIENTE','ENVIO_INCERTO','BLOQUEADO','CANCELADO'));
ALTER TABLE payout_entries ADD COLUMN gross_cents INTEGER;
ALTER TABLE payout_entries ADD COLUMN withholding_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payout_entries ADD COLUMN validated_by TEXT REFERENCES users(id);
ALTER TABLE payout_entries ADD COLUMN validated_at TEXT;
ALTER TABLE payout_entries ADD COLUMN validation_note TEXT;
ALTER TABLE payout_entries ADD COLUMN due_at TEXT;
ALTER TABLE payout_entries ADD COLUMN authorized_by TEXT REFERENCES users(id);
ALTER TABLE payout_entries ADD COLUMN authorized_at TEXT;
ALTER TABLE payout_entries ADD COLUMN second_approver_id TEXT REFERENCES users(id);
ALTER TABLE payout_entries ADD COLUMN bank_destination_id TEXT;
ALTER TABLE payout_entries ADD COLUMN transfer_id TEXT;
ALTER TABLE payout_entries ADD COLUMN transfer_status TEXT;
ALTER TABLE payout_entries ADD COLUMN transfer_fee_cents INTEGER;
ALTER TABLE payout_entries ADD COLUMN transfer_receipt_url TEXT;
ALTER TABLE payout_entries ADD COLUMN transfer_requested_at TEXT;
ALTER TABLE payout_entries ADD COLUMN sent_at TEXT;
ALTER TABLE payout_entries ADD COLUMN confirmed_at TEXT;
ALTER TABLE payout_entries ADD COLUMN failure_reason TEXT;
ALTER TABLE payout_entries ADD COLUMN blocked_from TEXT;
ALTER TABLE payout_entries ADD COLUMN blocked_reason TEXT;
ALTER TABLE payout_entries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payout_entries ADD COLUMN alerts_sent TEXT NOT NULL DEFAULT '';
ALTER TABLE payout_entries ADD COLUMN reprocess_requested_by TEXT REFERENCES users(id);
CREATE UNIQUE INDEX uq_payout_transfer ON payout_entries(transfer_id) WHERE transfer_id IS NOT NULL;

ALTER TABLE service_orders ADD COLUMN provider_fee_cents INTEGER;
ALTER TABLE service_orders ADD COLUMN provider_net_cents INTEGER;
ALTER TABLE service_orders ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN contested_at TEXT;
ALTER TABLE asaas_webhook_events ADD COLUMN payload_json TEXT;

-- Destino do repasse: chave Pix selada (AES-GCM); só a forma mascarada é exibida.
CREATE TABLE bank_destinations (
  id TEXT PRIMARY KEY,
  specialist_id TEXT NOT NULL REFERENCES users(id),
  pix_key_sealed TEXT NOT NULL,
  pix_key_hash TEXT NOT NULL,
  pix_key_type TEXT NOT NULL CHECK (pix_key_type IN ('CPF','EMAIL','PHONE','EVP')),
  masked_key TEXT NOT NULL,
  holder_name TEXT NOT NULL,
  holder_check TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDENTE_VERIFICACAO','VERIFICADA','RECUSADA','SUBSTITUIDA')),
  is_change INTEGER NOT NULL DEFAULT 0,
  available_from TEXT NOT NULL,
  verified_by TEXT REFERENCES users(id),
  second_approver_id TEXT REFERENCES users(id),
  verified_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_bank_destination_current ON bank_destinations(specialist_id) WHERE status IN ('PENDENTE_VERIFICACAO','VERIFICADA');

-- Reembolso: solicitação → análise → valor definido → devolução solicitada ao Asaas → devolvido.
CREATE TABLE care_refunds (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  protocol TEXT NOT NULL UNIQUE,
  requested_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SOLICITADO','EM_ANALISE','VALOR_DEFINIDO','DEVOLUCAO_SOLICITADA','DEVOLVIDO','RECUSADO','FALHA')),
  acts_total INTEGER NOT NULL,
  acts_done INTEGER NOT NULL,
  acts_cancelled INTEGER NOT NULL,
  paid_cents INTEGER NOT NULL,
  suggested_cents INTEGER NOT NULL,
  amount_cents INTEGER,
  balance_cents INTEGER,
  calc_memo TEXT NOT NULL,
  decided_by TEXT REFERENCES users(id),
  decision_note TEXT,
  decided_at TEXT,
  provider_status TEXT,
  nf_status TEXT NOT NULL DEFAULT 'PENDENTE_CONTADOR',
  requested_to_provider_at TEXT,
  refunded_at TEXT,
  receipt_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_care_refund_open ON care_refunds(order_id) WHERE status NOT IN ('RECUSADO','FALHA','DEVOLVIDO');

-- Ocorrências financeiras (chargeback, divergências, recuperação de repasse).
CREATE TABLE financial_occurrences (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES service_orders(id),
  payout_id TEXT REFERENCES payout_entries(id),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ABERTA','EM_RECUPERACAO','ENCERRADA')),
  recovery_cents INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL,
  resolution TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_occurrence_open ON financial_occurrences(order_id, kind) WHERE status <> 'ENCERRADA';
ALTER TABLE bank_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE care_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_occurrences ENABLE ROW LEVEL SECURITY;
` },
  { name: '019_cafe_lote_pops_lifescore', sql: `
-- 019a: Café com a ONEMA — lotes mensais por data (2 parágrafos), com fonte e edição bíblica.
ALTER TABLE devotionals ADD COLUMN scripture_edition TEXT;
ALTER TABLE devotionals ADD COLUMN source_url TEXT;
ALTER TABLE devotionals ADD COLUMN batch TEXT;

-- 019b: Biblioteca institucional de POPs (v1.0, 65 documentos). Conteúdo e hash imutáveis por versão;
-- publicação negada por padrão até a liberação do RT após homologação.
CREATE TABLE pop_documents (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BYTEA NOT NULL,
  review_status TEXT NOT NULL,
  publication_status TEXT NOT NULL CHECK (publication_status IN ('BLOQUEADO','PUBLICADO','SUSPENSO')),
  effective_from TEXT,
  status_note TEXT,
  status_by TEXT REFERENCES users(id),
  status_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (code, version)
);
CREATE TABLE pop_catalog_candidates (
  item_code TEXT NOT NULL,
  pop_code TEXT NOT NULL,
  package_key TEXT NOT NULL,
  mapping_status TEXT NOT NULL,
  PRIMARY KEY (item_code, pop_code)
);
-- Vínculo do POP ao atendimento (registro na Carteira): versão exata usada, autora, horário e justificativa.
CREATE TABLE care_event_pops (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES care_events(id),
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  pop_document_id TEXT NOT NULL REFERENCES pop_documents(id),
  pop_code TEXT NOT NULL,
  pop_version TEXT NOT NULL,
  pop_sha256 TEXT NOT NULL,
  reason TEXT NOT NULL,
  execution_status TEXT NOT NULL DEFAULT 'SELECIONADO_NAO_EXECUTADO',
  created_at TEXT NOT NULL,
  UNIQUE (event_id, pop_document_id)
);
CREATE INDEX ix_care_event_pops_patient ON care_event_pops(patient_id, created_at);
CREATE FUNCTION onema_pop_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pop document immutable'; END IF;
  IF NEW.content IS DISTINCT FROM OLD.content OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.code IS DISTINCT FROM OLD.code
     OR NEW.version IS DISTINCT FROM OLD.version OR NEW.title IS DISTINCT FROM OLD.title THEN
    RAISE EXCEPTION 'pop document immutable';
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER trg_pop_immutable BEFORE UPDATE OR DELETE ON pop_documents FOR EACH ROW EXECUTE FUNCTION onema_pop_immutable();
CREATE FUNCTION onema_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN RAISE EXCEPTION 'append-only record'; END $f$;
CREATE TRIGGER trg_care_event_pops_append BEFORE UPDATE OR DELETE ON care_event_pops FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE pop_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE pop_catalog_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE care_event_pops ENABLE ROW LEVEL SECURITY;

-- 019c: ONEMA Life Score v1.6 (índice descritivo de 24 itens confirmados pela enfermeira).
CREATE TABLE lifescore_assessments (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  event_id TEXT NOT NULL REFERENCES care_events(id),
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  model_hash TEXT NOT NULL,
  app_build TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  task_set_id TEXT NOT NULL,
  measurement_context_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('HOMOLOGATION','PRODUCTION')),
  synthetic INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RASCUNHO','PUBLICADA','RETIFICADA','ENCERRADA_SEM_SCORE')),
  responses_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  calculation_status TEXT,
  score_raw DOUBLE PRECISION,
  score_display TEXT,
  safety_level TEXT,
  interpretation TEXT,
  patient_summary TEXT,
  plan_kind TEXT CHECK (plan_kind IN ('RETORNO','SEM_RETORNO','DEFINIR_DEPOIS')),
  plan_date TEXT,
  plan_justification TEXT,
  plan_status TEXT CHECK (plan_status IN ('VIGENTE','AGENDADO','RECUSADO','SUBSTITUIDO','ENCERRADO_SEM_RESPOSTA','CANCELADO')),
  plan_status_at TEXT,
  reminders_opt_out INTEGER NOT NULL DEFAULT 0,
  supersedes_id TEXT REFERENCES lifescore_assessments(id),
  superseded_by TEXT,
  rectification_reason TEXT,
  close_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX ix_lifescore_patient ON lifescore_assessments(patient_id, published_at);
CREATE UNIQUE INDEX uq_lifescore_draft_event ON lifescore_assessments(event_id) WHERE status = 'RASCUNHO';
-- Publicada é imutável: só o encadeamento de retificação e a situação do plano podem mudar.
CREATE FUNCTION onema_lifescore_published() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE mutable text[] := ARRAY['plan_status','plan_status_at','reminders_opt_out','updated_at','status','superseded_by'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'RASCUNHO' THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'RASCUNHO' THEN
    -- Depois de publicada/encerrada, só a situação do plano, a recusa de lembretes e o encadeamento da retificação mudam.
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'PUBLICADA' AND NEW.status = 'RETIFICADA' AND NEW.superseded_by IS NOT NULL) THEN
      RAISE EXCEPTION 'lifescore assessment immutable';
    END IF;
    IF OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER trg_lifescore_published BEFORE UPDATE OR DELETE ON lifescore_assessments FOR EACH ROW EXECUTE FUNCTION onema_lifescore_published();

-- Preocupação de segurança registrada pela enfermeira: persiste independentemente do score.
CREATE TABLE lifescore_safety_events (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  event_id TEXT NOT NULL REFERENCES care_events(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  level TEXT NOT NULL CHECK (level IN ('IMMEDIATE','PRIORITY')),
  reason TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  handled_by TEXT REFERENCES users(id),
  handled_at TEXT,
  handled_note TEXT
);
CREATE INDEX ix_lifescore_safety_open ON lifescore_safety_events(handled_at, created_at);

-- Lembretes PRIME do plano humano (até 3 contatos: D-7, D, D+7 às 9h de São Paulo).
CREATE TABLE lifescore_reminders (
  id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL REFERENCES lifescore_assessments(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  plan_date TEXT NOT NULL,
  wave INTEGER NOT NULL,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PROGRAMADO','EM_PROCESSAMENTO','ENVIADO','FALHOU','CANCELADO','PULADO','ENCERRADO')),
  status_reason TEXT,
  app_sent_at TEXT,
  email_status TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (assessment_id, wave)
);
CREATE INDEX ix_lifescore_reminders_due ON lifescore_reminders(status, scheduled_at);

-- Liberação operacional (homologação + aprovação do RT) assinada no servidor; revogável.
CREATE TABLE lifescore_releases (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT REFERENCES users(id),
  revoke_reason TEXT
);
ALTER TABLE lifescore_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE lifescore_safety_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE lifescore_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE lifescore_releases ENABLE ROW LEVEL SECURITY;
` },
  { name: '020_jornada_painel', sql: `
-- 020a: Jornada de solicitação (ONEMA-JOR-001, 05/11/2026): endereço completo (selado), identificação do paciente,
-- janela de horário, orientação de materiais (sem cotação) e anexos (pedido médico/exame).
ALTER TABLE care_requests ADD COLUMN address_sealed TEXT;
ALTER TABLE care_requests ADD COLUMN patient_birth_date TEXT;
ALTER TABLE care_requests ADD COLUMN time_window TEXT;
ALTER TABLE care_requests ADD COLUMN relationship TEXT;
ALTER TABLE care_requests ADD COLUMN guidance_status TEXT NOT NULL DEFAULT 'NAO_APLICAVEL';
ALTER TABLE care_requests ADD COLUMN guidance_text TEXT;
ALTER TABLE care_requests ADD COLUMN guidance_by TEXT REFERENCES users(id);
ALTER TABLE care_requests ADD COLUMN guidance_at TEXT;
ALTER TABLE care_requests ADD COLUMN materials_confirmed_at TEXT;
CREATE TABLE care_request_documents (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES care_requests(id),
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('PEDIDO_MEDICO','EXAME','OUTRO')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX ix_care_request_documents ON care_request_documents(request_id);
ALTER TABLE care_request_documents ENABLE ROW LEVEL SECURITY;

-- 020b: Painel da especialista (ONEMA-UX-ESP-001): disponibilidade e preferências de alerta.
CREATE TABLE specialist_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  available INTEGER NOT NULL DEFAULT 1,
  available_changed_at TEXT,
  sound_alerts INTEGER NOT NULL DEFAULT 1,
  whatsapp_alerts INTEGER NOT NULL DEFAULT 0,
  whatsapp_phone TEXT,
  updated_at TEXT NOT NULL
);
ALTER TABLE specialist_preferences ENABLE ROW LEVEL SECURITY;

-- 020c: Aceites de documentos (doc, versão, hash, data do servidor e contexto). Append-only.
CREATE TABLE legal_acceptances (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  code TEXT NOT NULL,
  version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  context TEXT NOT NULL,
  accepted_at TEXT NOT NULL
);
CREATE INDEX ix_legal_acceptances_user ON legal_acceptances(user_id, code);
CREATE TRIGGER trg_legal_acceptances_append BEFORE UPDATE OR DELETE ON legal_acceptances FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE legal_acceptances ENABLE ROW LEVEL SECURITY;
` },
  { name: '021_telenfermagem', sql: `
-- 021: Telenfermagem (POP-ONEMA-TELE-001 v1.0) — HOMOLOGAÇÃO. Episódio remoto com máquina de estados, consentimento
-- append-only, sala temporária com token de curta duração (sem gravação), registro próprio com assinatura e adendos.
CREATE TABLE tele_episodes (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL UNIQUE,
  patient_id TEXT NOT NULL REFERENCES users(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  origin_event_id TEXT REFERENCES care_events(id),
  origin_specialist_id TEXT REFERENCES users(id),
  modality TEXT NOT NULL CHECK (modality IN ('RETORNO_ONLINE','MONITORAMENTO','CONSULTA_REMOTA')),
  protocol_version TEXT NOT NULL,
  reason TEXT NOT NULL,
  window_until TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SOLICITADO','TRIAGEM','OFERTADO','ACEITO','AGENDADO','EM_ATENDIMENTO','AGUARDANDO_REGISTRO','ASSINADO','CONCLUIDO',
    'INELEGIVEL','RECUSADO','EXPIRADO','CANCELADO','NAO_COMPARECEU','FALHA_TECNICA','ENCAMINHADO_PRESENCIAL','URGENCIA_ENCAMINHADA')),
  eligibility_note TEXT,
  eligibility_by TEXT REFERENCES users(id),
  pricing_rule TEXT CHECK (pricing_rule IN ('INCLUIDO','COBRADO')),
  pricing_reason TEXT,
  price_cents INTEGER,
  price_accepted_at TEXT,
  offered_to TEXT REFERENCES users(id),
  offer_expires_at TEXT,
  professional_id TEXT REFERENCES users(id),
  accepted_at TEXT,
  scheduled_at TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  call_started_at TEXT,
  call_ended_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  outcome_reason TEXT,
  outcome_plan TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_tele_episodes_patient ON tele_episodes(patient_id, created_at);
CREATE INDEX ix_tele_episodes_status ON tele_episodes(status);
ALTER TABLE tele_episodes ENABLE ROW LEVEL SECURITY;

CREATE TABLE tele_consents (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES tele_episodes(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('ACEITO','RECUSADO','REVOGADO')),
  created_at TEXT NOT NULL
);
CREATE INDEX ix_tele_consents_episode ON tele_consents(episode_id, created_at);
CREATE TRIGGER trg_tele_consents_append BEFORE UPDATE OR DELETE ON tele_consents FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE tele_consents ENABLE ROW LEVEL SECURITY;

-- Tokens de sala: só o hash é guardado; vida curta; nenhum arquivo de mídia é persistido (sem gravação).
CREATE TABLE tele_room_tokens (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES tele_episodes(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
ALTER TABLE tele_room_tokens ENABLE ROW LEVEL SECURITY;

CREATE TABLE tele_notes (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES tele_episodes(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  author_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('REGISTRO','ADENDO')),
  parent_note_id TEXT REFERENCES tele_notes(id),
  version INTEGER NOT NULL DEFAULT 1,
  dictation TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL,
  ai_suggested INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('RASCUNHO','ASSINADA')),
  content_hash TEXT,
  signed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Um único registro principal por episódio (impede assinatura duplicada); adendos versionados.
CREATE UNIQUE INDEX uq_tele_notes_main ON tele_notes(episode_id) WHERE kind = 'REGISTRO';
CREATE UNIQUE INDEX uq_tele_notes_version ON tele_notes(episode_id, version);
CREATE INDEX ix_tele_notes_patient ON tele_notes(patient_id, signed_at);
CREATE TRIGGER tele_note_locked BEFORE UPDATE ON tele_notes FOR EACH ROW EXECUTE FUNCTION onema_evolution_locked();
CREATE TRIGGER tele_note_no_delete BEFORE DELETE ON tele_notes FOR EACH ROW EXECUTE FUNCTION onema_forbid('tele note is immutable');
ALTER TABLE tele_notes ENABLE ROW LEVEL SECURITY;
` },
  { name: '022_validacao_parceiros', sql: `
-- 022: Validação documental de parceiros (guia v1.0, 12/10/2026): prova viva, categoria e UFs de atuação, versões de documentos
-- preservadas, conferências humanas append-only com evidência interna (print da consulta COREN/COFEN, só RT/autorizados),
-- histórico de decisões, suspensão e revalidação periódica.
ALTER TABLE specialist_applications DROP CONSTRAINT IF EXISTS specialist_applications_status_check;
ALTER TABLE specialist_applications ADD CONSTRAINT specialist_applications_status_check
  CHECK (status IN ('RASCUNHO','ENVIADA','PENDENCIA','APROVADA','RECUSADA','SUSPENSA'));
ALTER TABLE specialist_applications ADD COLUMN professional_category TEXT;
ALTER TABLE specialist_applications ADD COLUMN states_json TEXT;
ALTER TABLE specialist_applications ADD COLUMN review_reason TEXT NOT NULL DEFAULT 'INICIAL';
ALTER TABLE specialist_applications ADD COLUMN next_revalidation_at TEXT;
ALTER TABLE specialist_applications ADD COLUMN revalidation_notified_at TEXT;
ALTER TABLE specialist_applications ADD COLUMN suspended_reason TEXT;

ALTER TABLE specialist_documents DROP CONSTRAINT IF EXISTS specialist_documents_kind_check;
ALTER TABLE specialist_documents ADD CONSTRAINT specialist_documents_kind_check
  CHECK (kind IN ('FOTO','PROVA_VIVA','IDENTIDADE','COREN','DIPLOMA_FRENTE','DIPLOMA_VERSO','CERTIFICADO','COMPROVANTE_ENDERECO','OUTRO'));
ALTER TABLE specialist_documents ADD COLUMN superseded_at TEXT;
ALTER TABLE specialist_documents ADD COLUMN removed_at TEXT;

CREATE TABLE partner_verifications (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES specialist_applications(id),
  check_kind TEXT NOT NULL CHECK (check_kind IN ('PROVA_VIVA','IDENTIDADE','INSCRICAO','CATEGORIA','AUTENTICIDADE')),
  result TEXT NOT NULL CHECK (result IN ('CONFERIDA','PENDENTE','DIVERGENTE','INDISPONIVEL','NAO_ENCONTRADA','NAO_AUTENTICAVEL')),
  source TEXT,
  source_url TEXT,
  coren_number TEXT,
  coren_uf TEXT,
  consulted_at TEXT NOT NULL,
  note TEXT,
  review_reason TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX ix_partner_verifications_app ON partner_verifications(application_id, created_at);
CREATE TRIGGER trg_partner_verifications_append BEFORE UPDATE OR DELETE ON partner_verifications FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE partner_verifications ENABLE ROW LEVEL SECURITY;

-- Evidência interna (print da consulta oficial): vinculada à conferência; nunca exposta ao parceiro.
CREATE TABLE partner_verification_evidence (
  id TEXT PRIMARY KEY,
  verification_id TEXT NOT NULL REFERENCES partner_verifications(id),
  application_id TEXT NOT NULL REFERENCES specialist_applications(id),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX ix_partner_evidence_verification ON partner_verification_evidence(verification_id);
CREATE TRIGGER trg_partner_evidence_append BEFORE UPDATE OR DELETE ON partner_verification_evidence FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE partner_verification_evidence ENABLE ROW LEVEL SECURITY;

CREATE TABLE partner_application_events (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES specialist_applications(id),
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  note TEXT,
  review_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_partner_events_app ON partner_application_events(application_id, created_at);
CREATE TRIGGER trg_partner_events_append BEFORE UPDATE OR DELETE ON partner_application_events FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE partner_application_events ENABLE ROW LEVEL SECURITY;
` },
  { name: '023_carteira_plano_alertas', sql: `
-- 023: Carteira Digital (especificação v1.0 aprovada pelo RT para homologação): plano de cuidados a partir de instrução
-- profissional validada, motor de alertas configurável (regras versionadas; clínicas só com aprovação do RT),
-- fila com ciclo de vida, escalonamento, deduplicação, entregas por canal e trilha append-only.
CREATE TABLE care_plan_items (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  source_event_id TEXT NOT NULL REFERENCES care_events(id),
  previous_item_id TEXT REFERENCES care_plan_items(id),
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  due_at TEXT NOT NULL,
  recurrence_days INTEGER,
  ask_followup INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ATIVO','CONCLUIDO','CANCELADO')),
  completed_at TEXT,
  followup_answer TEXT,
  followup_note TEXT,
  cancel_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_care_plan_patient ON care_plan_items(patient_id, status, due_at);
ALTER TABLE care_plan_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE alert_rules (
  code TEXT NOT NULL,
  version INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('LEMBRETE','CLINICO','ADMINISTRATIVO','TECNICO')),
  title TEXT NOT NULL,
  source_protocol TEXT,
  trigger_desc TEXT NOT NULL,
  recipient TEXT NOT NULL CHECK (recipient IN ('PACIENTE','ENFERMEIRO','RT','OPERACAO','TECNICA')),
  message TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('BAIXA','MEDIA','ALTA')),
  owner_role TEXT NOT NULL,
  substitute_role TEXT,
  coverage TEXT,
  ack_hours INTEGER,
  action_hours INTEGER,
  escalate_to TEXT,
  channels_json TEXT NOT NULL,
  dedupe_desc TEXT NOT NULL,
  test_evidence TEXT,
  fictitious INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('RASCUNHO','APROVADA','SUSPENSA')),
  approved_by TEXT REFERENCES users(id),
  approved_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (code, version)
);
ALTER TABLE alert_rules ENABLE ROW LEVEL SECURITY;

CREATE TABLE care_alerts (
  id TEXT PRIMARY KEY,
  rule_code TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  patient_id TEXT REFERENCES users(id),
  subject_type TEXT,
  subject_id TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  recipient TEXT NOT NULL,
  owner_role TEXT NOT NULL,
  assigned_to TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('PENDENTE','RECONHECIDO','EM_TRATAMENTO','RESOLVIDO','ENCERRADO')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  ack_due_at TEXT,
  action_due_at TEXT,
  escalation_level INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX ix_care_alerts_status ON care_alerts(status, priority, created_at);
CREATE INDEX ix_care_alerts_patient ON care_alerts(patient_id, created_at);
CREATE INDEX ix_care_alerts_assigned ON care_alerts(assigned_to, status);
ALTER TABLE care_alerts ENABLE ROW LEVEL SECURITY;

CREATE TABLE care_alert_events (
  id TEXT PRIMARY KEY,
  alert_id TEXT NOT NULL REFERENCES care_alerts(id),
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  channel TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_care_alert_events ON care_alert_events(alert_id, created_at);
CREATE TRIGGER trg_care_alert_events_append BEFORE UPDATE OR DELETE ON care_alert_events FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE care_alert_events ENABLE ROW LEVEL SECURITY;
` },
  { name: '024_atendimento_online', sql: `
-- 024: atendimentos online do catálogo (monitoramento, orientação on-line e atos remotos dos pacotes) pela sala de vídeo
-- da Telenfermagem: horário combinado, início (entrada da enfermeira) e fim da chamada.
ALTER TABLE care_events ADD COLUMN call_scheduled_at TEXT;
ALTER TABLE care_events ADD COLUMN call_started_at TEXT;
ALTER TABLE care_events ADD COLUMN call_ended_at TEXT;
` },
  { name: '025_candidatura_endereco_foto', sql: `
-- 025: candidatura (ajustes RT 16/11/2026): endereço residencial completo (selado) e foto de perfil substituível
-- pela própria especialista depois da aprovação (versões anteriores preservadas).
ALTER TABLE specialist_applications ADD COLUMN address_sealed TEXT;
` },
  { name: '026_recusa_oferta', sql: `
-- 026: recusa de oferta pela especialista (sem penalidade): a oferta some só para quem recusou e segue para a rede.
CREATE TABLE specialist_offer_declines (
  event_id TEXT NOT NULL REFERENCES care_events(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_id, specialist_id)
);
ALTER TABLE specialist_offer_declines ENABLE ROW LEVEL SECURITY;
` },
  { name: '027_lifescore_v04', sql: `
-- 027: Life Score v0.4 (modelo OLS-8-HOM-0.1): segurança com ação/responsável/situação, respostas do paciente ao plano
-- (Guardian −7/0/+7: solicitar, lembrar depois, já agendei, não quero retornar), pendências da equipe e registros de teste do RT.
ALTER TABLE lifescore_safety_events DROP CONSTRAINT IF EXISTS lifescore_safety_events_level_check;
ALTER TABLE lifescore_safety_events ADD CONSTRAINT lifescore_safety_events_level_check CHECK (level IN ('IMMEDIATE','PRIORITY','ROUTINE'));
ALTER TABLE lifescore_safety_events ADD COLUMN action_taken TEXT;
ALTER TABLE lifescore_safety_events ADD COLUMN responsible TEXT;
ALTER TABLE lifescore_safety_events ADD COLUMN status TEXT NOT NULL DEFAULT 'ABERTA';

ALTER TABLE lifescore_assessments DROP CONSTRAINT IF EXISTS lifescore_assessments_plan_status_check;
ALTER TABLE lifescore_assessments ADD CONSTRAINT lifescore_assessments_plan_status_check CHECK (plan_status IN
  ('VIGENTE','AGENDADO','RECUSADO','SUBSTITUIDO','ENCERRADO_SEM_RESPOSTA','CANCELADO','SOLICITADO','PAUSADO','CONTRATADO'));
ALTER TABLE lifescore_assessments ADD COLUMN team_note TEXT;
ALTER TABLE lifescore_assessments ADD COLUMN team_note_by TEXT REFERENCES users(id);
ALTER TABLE lifescore_assessments ADD COLUMN team_note_at TEXT;
CREATE OR REPLACE FUNCTION onema_lifescore_published() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE mutable text[] := ARRAY['plan_status','plan_status_at','reminders_opt_out','updated_at','status','superseded_by','team_note','team_note_by','team_note_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'RASCUNHO' THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'RASCUNHO' THEN
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'PUBLICADA' AND NEW.status = 'RETIFICADA' AND NEW.superseded_by IS NOT NULL) THEN
      RAISE EXCEPTION 'lifescore assessment immutable';
    END IF;
    IF OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN RAISE EXCEPTION 'lifescore assessment immutable'; END IF;
  END IF;
  RETURN NEW;
END $f$;

-- Histórico das respostas do paciente ao plano (separado de envio de mensagem e de contratação).
CREATE TABLE lifescore_plan_responses (
  id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL REFERENCES lifescore_assessments(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  resulting_status TEXT,
  created_at TEXT NOT NULL
);
CREATE TRIGGER trg_ls_plan_responses_append BEFORE UPDATE OR DELETE ON lifescore_plan_responses FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE lifescore_plan_responses ENABLE ROW LEVEL SECURITY;

-- Modo de testes do RT (homologação): esperado × observado, evidência, build/modelo, responsável. Não ativa produção.
CREATE TABLE lifescore_test_records (
  id TEXT PRIMARY KEY,
  assessment_id TEXT REFERENCES lifescore_assessments(id),
  case_code TEXT NOT NULL,
  expected TEXT NOT NULL,
  observed TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('APROVADO','REPROVADO','AJUSTE_SOLICITADO','EM_ANALISE')),
  evidence TEXT,
  build TEXT NOT NULL,
  model_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE TRIGGER trg_ls_test_records_append BEFORE UPDATE OR DELETE ON lifescore_test_records FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE lifescore_test_records ENABLE ROW LEVEL SECURITY;
` },
  { name: '028_motor_ofertas_agenda', sql: `
-- 028: PAC-03 / motor de ofertas (RT, 17/11/2026) e ajustes de automação (RT, 20/11/2026).
-- Pacotes com vários eventos: só a avaliação inicial entra em oferta após o pagamento; os demais ficam "A programar"
-- até a Central validar a janela. Ondas (profissional de referência primeiro), vencimento da janela e pendências da Central.
ALTER TABLE care_events DROP CONSTRAINT IF EXISTS care_events_status_check;
ALTER TABLE care_events ADD CONSTRAINT care_events_status_check CHECK (status IN ('AGUARDANDO_PAGAMENTO','A_PROGRAMAR','DISPONIVEL','ACEITO','CONCLUIDO','CANCELADO'));
ALTER TABLE care_events ADD COLUMN window_start TEXT;
ALTER TABLE care_events ADD COLUMN window_end TEXT;
ALTER TABLE care_events ADD COLUMN window_label TEXT;
ALTER TABLE care_events ADD COLUMN plan_validated_at TEXT;
ALTER TABLE care_events ADD COLUMN plan_validated_by TEXT REFERENCES users(id);
ALTER TABLE care_events ADD COLUMN offer_opens_at TEXT;
ALTER TABLE care_events ADD COLUMN depends_on_seq INTEGER;
ALTER TABLE care_events ADD COLUMN offer_published_at TEXT;
ALTER TABLE care_events ADD COLUMN offer_wave INTEGER NOT NULL DEFAULT 0;
ALTER TABLE care_events ADD COLUMN reference_specialist_id TEXT REFERENCES users(id);
ALTER TABLE care_events ADD COLUMN reference_until TEXT;
ALTER TABLE care_events ADD COLUMN attention TEXT;
ALTER TABLE care_events ADD COLUMN attention_at TEXT;
-- Agendamento (ajustes 09/10): proposta da especialista, confirmação ou pedido de alteração do paciente, com versão.
ALTER TABLE care_events ADD COLUMN schedule_status TEXT;
ALTER TABLE care_events ADD COLUMN schedule_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE care_events ADD COLUMN schedule_change_at TEXT;
ALTER TABLE care_events ADD COLUMN schedule_responded_at TEXT;
-- Presença na sala remota (ajuste 05): visto por último e início efetivo da sessão (os dois presentes).
ALTER TABLE care_events ADD COLUMN call_patient_seen_at TEXT;
ALTER TABLE care_events ADD COLUMN call_specialist_seen_at TEXT;
ALTER TABLE care_events ADD COLUMN call_session_started_at TEXT;

ALTER TABLE care_requests ADD COLUMN window_start TEXT;
ALTER TABLE care_requests ADD COLUMN window_end TEXT;
ALTER TABLE care_requests ADD COLUMN window_label TEXT;

-- Histórico do motor (convites, ondas, recusas, aceite, vencimento, ações da Central). Append-only.
CREATE TABLE care_offer_log (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES care_events(id),
  kind TEXT NOT NULL,
  wave INTEGER,
  specialist_id TEXT REFERENCES users(id),
  actor_id TEXT REFERENCES users(id),
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_care_offer_log_event ON care_offer_log(event_id, created_at);
CREATE TRIGGER trg_care_offer_log_append BEFORE UPDATE OR DELETE ON care_offer_log FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE care_offer_log ENABLE ROW LEVEL SECURITY;

-- Histórico das propostas de horário (cada remarcação é uma nova proposta rastreável). Append-only.
CREATE TABLE care_schedule_log (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES care_events(id),
  rev INTEGER NOT NULL,
  action TEXT NOT NULL,
  proposed_time TEXT,
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX ix_care_schedule_log_event ON care_schedule_log(event_id, rev);
CREATE TRIGGER trg_care_schedule_log_append BEFORE UPDATE OR DELETE ON care_schedule_log FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE care_schedule_log ENABLE ROW LEVEL SECURITY;

-- Ajuste 01: uma ocorrência recorrente gera no máximo uma próxima (duas abas/reenvio não duplicam).
CREATE UNIQUE INDEX ux_care_plan_next ON care_plan_items(previous_item_id) WHERE previous_item_id IS NOT NULL;

-- Ajuste 04: foto opcional do paciente/responsável (enviada pela própria pessoa; nunca importada).
CREATE TABLE user_photos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE INDEX ix_user_photos_user ON user_photos(user_id, created_at);
ALTER TABLE user_photos ENABLE ROW LEVEL SECURITY;

-- Pedidos em andamento (PAC-03, p. 7): eventos futuros de pacotes ofertados antes da regra voltam para "A programar";
-- aceites já registrados vão para a Central confirmar ou corrigir a agenda. Histórico e pagamento preservados.
INSERT INTO care_offer_log (id, event_id, kind, note, created_at)
  SELECT gen_random_uuid()::text, e.id, 'CONVITE_ENCERRADO', 'Revisão da ativação do motor: evento futuro ofertado antes da programação.', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM care_events e WHERE e.status = 'DISPONIVEL'
    AND e.seq > (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id)
    AND (SELECT COUNT(*) FROM care_events x WHERE x.order_id = e.order_id) > 1;
UPDATE care_events e SET status = 'A_PROGRAMAR', depends_on_seq = (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id)
  WHERE e.status = 'DISPONIVEL'
    AND e.seq > (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id)
    AND (SELECT COUNT(*) FROM care_events x WHERE x.order_id = e.order_id) > 1;
UPDATE care_events e SET depends_on_seq = (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id)
  WHERE e.status = 'AGUARDANDO_PAGAMENTO' AND e.seq > (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id);
UPDATE care_events e SET attention = 'REVISAR_AGENDA', attention_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE e.status = 'ACEITO' AND e.started_at IS NULL
    AND e.seq > (SELECT MIN(x.seq) FROM care_events x WHERE x.order_id = e.order_id)
    AND EXISTS (SELECT 1 FROM care_events x WHERE x.order_id = e.order_id AND x.seq < e.seq AND x.status <> 'CONCLUIDO');
` },
  { name: '029_lembretes_cadastro', sql: `
-- 029: Lembretes do plano de cuidados (comando do RT, 20/11/2026) e cadastro do paciente (ajuste A01, 22/11/2026).
-- Plano: cada orientação é uma série (series_id = primeira ocorrência); tipo, vigência obrigatória (encerramento/revisão),
-- ciência separada da realização, preferências de aviso do paciente, pedidos de revisão e trilha append-only.
ALTER TABLE care_plan_items DROP CONSTRAINT IF EXISTS care_plan_items_status_check;
ALTER TABLE care_plan_items ADD CONSTRAINT care_plan_items_status_check CHECK (status IN ('ATIVO','CIENTE','CONCLUIDO','EXPIRADO','CANCELADO'));
ALTER TABLE care_plan_items ADD COLUMN series_id TEXT;
ALTER TABLE care_plan_items ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'GERAL';
ALTER TABLE care_plan_items ADD COLUMN care_frequency TEXT;
ALTER TABLE care_plan_items ADD COLUMN reminders_until TEXT;
ALTER TABLE care_plan_items ADD COLUMN until_kind TEXT;
ALTER TABLE care_plan_items ADD COLUMN acked_at TEXT;
ALTER TABLE care_plan_items ADD COLUMN acked_by TEXT REFERENCES users(id);
ALTER TABLE care_plan_items ADD COLUMN schedule_report TEXT;
ALTER TABLE care_plan_items ADD COLUMN released_at TEXT;
-- Série das ocorrências existentes: a raiz é a primeira ocorrência da cadeia (previous_item_id).
WITH RECURSIVE chain(id, root) AS (
  SELECT id, id FROM care_plan_items WHERE previous_item_id IS NULL
  UNION ALL SELECT c.id, ch.root FROM care_plan_items c JOIN chain ch ON c.previous_item_id = ch.id
) UPDATE care_plan_items i SET series_id = chain.root FROM chain WHERE chain.id = i.id;
UPDATE care_plan_items SET series_id = id WHERE series_id IS NULL;
CREATE INDEX ix_care_plan_series ON care_plan_items(series_id, due_at);
-- Ocorrências já disponibilizadas (data passada) contam como liberadas.
UPDATE care_plan_items SET released_at = due_at WHERE due_at <= to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

-- Preferência de avisos do paciente, por orientação (série). Ausência = avisos ativos na frequência original.
CREATE TABLE care_plan_reminder_prefs (
  series_id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK (mode IN ('ATIVO','ESPACADO','PAUSADO','DESATIVADO','SUSPENSO_SEM_INTERACAO')),
  interval_days INTEGER,
  paused_until TEXT,
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL
);
ALTER TABLE care_plan_reminder_prefs ENABLE ROW LEVEL SECURITY;

-- Trilha da série: disponibilização, ciência, realização, preferência, agendamento informado, pedido de revisão, programação.
CREATE TABLE care_plan_reminder_events (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  item_id TEXT REFERENCES care_plan_items(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id),
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_care_plan_reminder_events ON care_plan_reminder_events(series_id, created_at);
CREATE UNIQUE INDEX ux_care_plan_released ON care_plan_reminder_events(item_id) WHERE kind = 'DISPONIBILIZADO';
CREATE UNIQUE INDEX ux_care_plan_acked ON care_plan_reminder_events(item_id) WHERE kind = 'CIENTE';
CREATE TRIGGER trg_care_plan_reminder_events_append BEFORE UPDATE OR DELETE ON care_plan_reminder_events FOR EACH ROW EXECUTE FUNCTION onema_append_only();
ALTER TABLE care_plan_reminder_events ENABLE ROW LEVEL SECURITY;

-- "Acredito que não preciso mais" e programações sem término: pendências para a Enfermagem/RT (não encerram a orientação).
CREATE TABLE care_plan_reviews (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  patient_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('PEDIDO_PACIENTE','PARAMETRIZACAO','REVISAO_PROGRAMADA','AJUDA_AGENDAR')),
  status TEXT NOT NULL CHECK (status IN ('ABERTA','RESOLVIDA')),
  note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolution TEXT
);
CREATE UNIQUE INDEX ux_care_plan_reviews_open ON care_plan_reviews(series_id, kind) WHERE status = 'ABERTA';
ALTER TABLE care_plan_reviews ENABLE ROW LEVEL SECURITY;
-- Migração sem repetição infinita: séries ativas sem término/revisão aguardam a parametrização do RT (sem inventar prazo).
INSERT INTO care_plan_reviews (id, series_id, patient_id, kind, status, note, created_at)
  SELECT gen_random_uuid()::text, s.series_id, s.patient_id, 'PARAMETRIZACAO', 'ABERTA', 'Programação de avisos sem término ou revisão (anterior ao novo motor).', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM (SELECT DISTINCT series_id, patient_id FROM care_plan_items WHERE status = 'ATIVO' AND recurrence_days IS NOT NULL) s;

-- Cadastro do próprio paciente (A01): usado para preencher "O cuidado é para mim"; nunca sobrescrito por uma solicitação.
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN birth_date TEXT;
ALTER TABLE users ADD COLUMN address_sealed TEXT;
` },
  { name: '030_atividades_interativas', sql: `
-- 030: Atividades integradoras oficiais (ONEMA-ACA-ATI-INTERATIVA v1.2, RT 26/11/2026): caso, cena, narração,
-- transições e retornos por alternativa. O gabarito continua só no servidor (options_json).
ALTER TABLE academy_activities ADD COLUMN content_json TEXT;
ALTER TABLE academy_activity_steps ADD COLUMN content_json TEXT;
` },
  { name: '031_specialist_onema_id', sql: `
-- 031: ID ONEMA do especialista (ONEMA-DEV-RT-ID-001, 01/12/2026): número interno sequencial, único e imutável,
-- gerado no envio da candidatura (antes da aprovação do RT; não autoriza atendimento). Visível só ao RT/administração.
-- A chave técnica (id) continua sendo o vínculo com atendimentos, documentos, avaliações e financeiro.
ALTER TABLE specialist_applications ADD COLUMN onema_id BIGINT;
CREATE UNIQUE INDEX uq_specialist_application_onema_id ON specialist_applications(onema_id);
-- Sequência atômica (nunca MAX+1). Lacunas por falha/cancelamento são aceitas; números não são reutilizados.
CREATE SEQUENCE specialist_onema_id_seq AS BIGINT START WITH 1 MINVALUE 1 NO CYCLE;
REVOKE ALL ON SEQUENCE specialist_onema_id_seq FROM PUBLIC;

-- Migração única: cadastros já enviados (não rascunhos) em ordem de criação, desempate pela chave primária.
WITH ordered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM specialist_applications WHERE status <> 'RASCUNHO'
)
UPDATE specialist_applications s SET onema_id = o.n FROM ordered o WHERE s.id = o.id;
-- Trilha de auditoria da migração (um registro por cadastro preenchido) e histórico interno do cadastro.
INSERT INTO audit_events (id, actor_id, action, subject_type, subject_id, meta_json, occurred_at)
  SELECT gen_random_uuid()::text, NULL, 'SPECIALIST_ONEMA_ID_ASSIGNED', 'specialist_application', id,
    '{"onemaId":"' || lpad(onema_id::text, greatest(4, length(onema_id::text)), '0') || '","source":"migracao_031"}', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM specialist_applications WHERE onema_id IS NOT NULL;
INSERT INTO partner_application_events (id, application_id, actor_id, action, note, review_reason, created_at)
  SELECT gen_random_uuid()::text, id, NULL, 'ID_ONEMA_GERADO', 'ID ONEMA ' || lpad(onema_id::text, greatest(4, length(onema_id::text)), '0') || ' atribuído na migração dos cadastros existentes.', NULL,
    to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM specialist_applications WHERE onema_id IS NOT NULL;
-- A sequência continua acima do maior ID atribuído.
SELECT setval('specialist_onema_id_seq', COALESCE((SELECT MAX(onema_id) FROM specialist_applications), 0) + 1, false);

-- Proteção no banco: o ID nunca muda depois de atribuído; qualquer cadastro que sai do rascunho recebe o próximo número.
CREATE OR REPLACE FUNCTION onema_specialist_id_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.onema_id IS NOT NULL AND NEW.onema_id IS DISTINCT FROM OLD.onema_id THEN
    RAISE EXCEPTION 'onema_id is immutable';
  END IF;
  IF NEW.onema_id IS NULL AND NEW.status <> 'RASCUNHO' THEN
    NEW.onema_id := nextval('specialist_onema_id_seq');
  END IF;
  RETURN NEW;
END $fn$;
CREATE TRIGGER specialist_onema_id_guard BEFORE INSERT OR UPDATE ON specialist_applications FOR EACH ROW EXECUTE FUNCTION onema_specialist_id_guard();
ALTER TABLE specialist_applications ADD CONSTRAINT specialist_applications_onema_id_required CHECK (status = 'RASCUNHO' OR onema_id IS NOT NULL);
ALTER TABLE specialist_applications ADD CONSTRAINT specialist_applications_onema_id_positive CHECK (onema_id IS NULL OR onema_id > 0);
` },
  { name: '032_termo_especialista_v12', sql: `
-- 032: Termo de Adesão, Parceria e Responsabilidade Profissional (ONEMA-JUR-ESP-001 v1.2, 04/12/2026).
-- Aceite versionado: texto aceito (snapshot imutável em legal_texts) e evidência técnica proporcional (hashes de IP e
-- navegador, sessão autenticada). O aceite de cada oferta guarda a versão do termo vigente aceita naquele momento.
ALTER TABLE legal_acceptances ADD COLUMN legal_text_id TEXT REFERENCES legal_texts(id);
ALTER TABLE legal_acceptances ADD COLUMN evidence_json TEXT;
CREATE INDEX ix_legal_acceptances_code ON legal_acceptances(code, version);
ALTER TABLE care_events ADD COLUMN partner_term_version TEXT;
ALTER TABLE care_events ADD COLUMN partner_term_hash TEXT;
ALTER TABLE tele_episodes ADD COLUMN partner_term_version TEXT;
` },
  { name: '033_web_push', sql: `
-- 033: Web Push (ONEMA-CALL-001, app fechado): assinaturas do navegador por aparelho e marcador de envio por oferta.
-- Nenhum dado de paciente é gravado aqui; o conteúdo da notificação é fixo ("PACIENTE · Chamando...").
CREATE TABLE web_push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  disabled_at TEXT
);
CREATE INDEX ix_web_push_subscriptions_user ON web_push_subscriptions(user_id) WHERE disabled_at IS NULL;
-- Um envio por pessoa e referência (ex.: "offer:<evento>"): a mesma oferta não toca duas vezes no mesmo aparelho.
CREATE TABLE web_push_sent (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (user_id, ref)
);
CREATE INDEX ix_web_push_sent_at ON web_push_sent(sent_at);
` },
  { name: '034_campanhas_mensais', sql: `
-- 034: Campanhas preventivas mensais ONEMA (pacote V5.8.1, 30/11/2026). Mídia privada no banco (nunca em pasta pública),
-- carregada no build a partir de server/content/campanhas com SHA-256 conferido contra o manifesto do pacote.
-- Exibição: somente o mês vigente (America/Sao_Paulo) com liberação explícita do RT ("homologar e liberar").
CREATE TABLE campaign_media (
  content_version TEXT NOT NULL,
  month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  kind TEXT NOT NULL CHECK (kind IN ('AUDIO','IMAGE','VTT')),
  mime TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BYTEA NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (content_version, month, kind)
);
-- Uma liberação por período (AAAA-MM): vale só para a versão de conteúdo e o áudio homologados (troca de áudio exige nova liberação).
CREATE TABLE campaign_releases (
  period TEXT PRIMARY KEY CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  content_version TEXT NOT NULL,
  audio_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('LIBERADA','REVOGADA')),
  approved_by TEXT REFERENCES users(id),
  approved_at TEXT,
  approval_note TEXT,
  revoked_by TEXT REFERENCES users(id),
  revoked_at TEXT,
  revoke_note TEXT,
  updated_at TEXT NOT NULL,
  CHECK (month = CAST(substring(period FROM 6 FOR 2) AS INTEGER))
);
` },
  { name: '035_voucher_checkout', sql: `
-- 035: ONEMA-INT-001 v1.1 (02/12/2026) — piloto Asaas, checkout por modalidade, ONEMA Voucher e comprovante de cortesia.
-- Piloto: com chave de produção, só contas desta lista recebem cobrança real (as demais não são cobradas).
CREATE TABLE payment_pilot_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  note TEXT,
  added_by TEXT REFERENCES users(id),
  added_at TEXT NOT NULL
);
-- Tarifas por modalidade (versionadas: cada alteração é uma nova versão com autor e vigência; a anterior fica no histórico).
CREATE TABLE payment_fee_tables (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE,
  pix_enabled INTEGER NOT NULL DEFAULT 1,
  boleto_enabled INTEGER NOT NULL DEFAULT 1,
  credit_enabled INTEGER NOT NULL DEFAULT 0,
  credit_max_installments INTEGER NOT NULL DEFAULT 6 CHECK (credit_max_installments BETWEEN 1 AND 6),
  credit_bands_json TEXT NOT NULL DEFAULT '[]',
  debit_enabled INTEGER NOT NULL DEFAULT 0,
  debit_fixed_cents INTEGER NOT NULL DEFAULT 0,
  debit_bps INTEGER NOT NULL DEFAULT 0,
  min_charge_cents INTEGER NOT NULL DEFAULT 500,
  valid_from TEXT NOT NULL,
  note TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);
INSERT INTO payment_fee_tables (id, version, valid_from, note, created_at)
  VALUES ('fee-v1', 1, '2026-12-01T00:00:00.000Z', 'Inicial: Pix e boleto sem acréscimo. Cartão bloqueado até o RT cadastrar as tarifas.', '2026-12-01T00:00:00.000Z');

-- ONEMA Voucher: concessão individual pelo RT/CEO, antes da cobrança.
CREATE SEQUENCE voucher_seq START 1;
CREATE TABLE vouchers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  beneficiary_id TEXT NOT NULL REFERENCES users(id),
  responsible_id TEXT REFERENCES users(id),
  item_code TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('PERCENTUAL','VALOR_FIXO','CORTESIA_INTEGRAL')),
  value INTEGER NOT NULL CHECK (value >= 0),
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses BETWEEN 1 AND 50),
  reason_category TEXT NOT NULL,
  reason_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ATIVO','RESERVADO','UTILIZADO','EXPIRADO','REVOGADO')),
  subsidy_confirmed INTEGER NOT NULL DEFAULT 0,
  preview_json TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (valid_to >= valid_from)
);
CREATE INDEX ix_vouchers_beneficiary ON vouchers(beneficiary_id, status);
CREATE INDEX ix_vouchers_responsible ON vouchers(responsible_id, status) WHERE responsible_id IS NOT NULL;
-- Uso por pedido (reserva atômica): um voucher por pedido, nunca dois pedidos acima do limite de usos.
CREATE TABLE voucher_redemptions (
  id TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL REFERENCES vouchers(id),
  order_id TEXT NOT NULL UNIQUE REFERENCES service_orders(id),
  discount_cents INTEGER NOT NULL,
  subsidy_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('RESERVED','USED','RELEASED')),
  release_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_voucher_redemptions_voucher ON voucher_redemptions(voucher_id, status);
-- Histórico de alterações (autor, data e o que mudou).
CREATE TABLE voucher_events (
  id TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL REFERENCES vouchers(id),
  action TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id),
  order_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_voucher_events_voucher ON voucher_events(voucher_id, created_at);

-- Valores congelados na confirmação do pedido (modalidade, parcelas, acréscimo de cartão, voucher e subsídio).
ALTER TABLE service_orders ADD COLUMN payment_modality TEXT;
ALTER TABLE service_orders ADD COLUMN installments INTEGER NOT NULL DEFAULT 1;
ALTER TABLE service_orders ADD COLUMN net_commercial_cents INTEGER;
ALTER TABLE service_orders ADD COLUMN card_fee_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN fee_table_version INTEGER;
ALTER TABLE service_orders ADD COLUMN voucher_id TEXT REFERENCES vouchers(id);
ALTER TABLE service_orders ADD COLUMN voucher_discount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN subsidy_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN provider_installment_ref TEXT;
-- Cortesia integral: liberação sem cobrança (nunca registrada como pagamento recebido).
ALTER TABLE service_orders ADD COLUMN courtesy_authorized_at TEXT;

-- Documentos do titular na Carteira Digital (comprovante de cortesia; NFS-e fica em fluxo próprio).
CREATE TABLE doc_counters (
  prefix TEXT PRIMARY KEY,
  last INTEGER NOT NULL
);
CREATE TABLE patient_documents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('COMPROVANTE_CORTESIA')),
  number TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL REFERENCES service_orders(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  data_json TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  email_to TEXT,
  email_sent_at TEXT,
  resend_count INTEGER NOT NULL DEFAULT 0,
  last_resent_at TEXT,
  UNIQUE (kind, order_id)
);
CREATE INDEX ix_patient_documents_owner ON patient_documents(owner_id, issued_at);
` },
  { name: '036_repasse_nfse', sql: `
-- 036: ONEMA-INT-001 v1.1 (02/12/2026) — prazo de repasse em dias úteis e NFS-e pelo Asaas.
-- Repasse: D0 = dia (São Paulo) em que conclusão e validação estão satisfeitas; previsão D+2 úteis;
-- limite D+2 (D0 seg–qua) ou D+4 úteis (qui–dom). Previsão revisada quando há falha ou saldo insuficiente.
ALTER TABLE payout_entries ADD COLUMN d0_date TEXT;
ALTER TABLE payout_entries ADD COLUMN forecast_date TEXT;
ALTER TABLE payout_entries ADD COLUMN limit_date TEXT;
ALTER TABLE payout_entries ADD COLUMN revised_forecast_date TEXT;
ALTER TABLE payout_entries ADD COLUMN processing_at TEXT;

-- Perfis fiscais versionados (configuração registrada no Asaas; não é carga tributária efetiva).
CREATE TABLE fiscal_profiles (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL CHECK (code IN ('ENFERMAGEM','PLATAFORMA_DIGITAL')),
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  national_code TEXT NOT NULL,
  informed_code TEXT NOT NULL,
  nbs TEXT NOT NULL,
  iss_rate_bp INTEGER NOT NULL,
  municipal_service_id TEXT,
  asaas_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (code, version)
);
-- Associação CAT → perfil fiscal (versionada; CAT nunca é código tributário). blocked = sem emissão automática.
CREATE TABLE fiscal_cat_mappings (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  item_prefix TEXT NOT NULL,
  profile_code TEXT,
  blocked INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (version, item_prefix)
);
-- Uma NFS-e por pedido (idempotência): nunca uma por parcela, nunca para cortesia.
CREATE TABLE fiscal_invoices (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES service_orders(id),
  patient_id TEXT NOT NULL REFERENCES users(id),
  profile_id TEXT NOT NULL REFERENCES fiscal_profiles(id),
  mapping_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SOLICITADA','AGENDADA','SINCRONIZADA','AUTORIZADA','ERRO','CANCELAMENTO_EM_PROCESSAMENTO','CANCELADA','CANCELAMENTO_NEGADO','ENVIO_INCERTO')),
  asaas_invoice_id TEXT UNIQUE,
  asaas_payment_id TEXT,
  value_cents INTEGER NOT NULL,
  service_description TEXT NOT NULL,
  competence_date TEXT NOT NULL,
  number TEXT,
  validation_code TEXT,
  pdf_url TEXT,
  xml_url TEXT,
  error TEXT,
  review_note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_by TEXT REFERENCES users(id),
  authorized_at TEXT,
  last_resend_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_fiscal_invoices_patient ON fiscal_invoices(patient_id);
CREATE INDEX ix_fiscal_invoices_status ON fiscal_invoices(status);
ALTER TABLE fiscal_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiscal_cat_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiscal_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE asaas_webhook_events ADD COLUMN IF NOT EXISTS invoice_id TEXT;
-- Versão 1 (configuração registrada no Asaas em 02/12/2026; ONEMA-INT-001 doc. 06).
INSERT INTO fiscal_profiles (id, code, version, name, national_code, informed_code, nbs, iss_rate_bp, asaas_default, created_at) VALUES
  ('fp-enfermagem-v1', 'ENFERMAGEM', 1, 'Enfermagem', '040601', '04.06.01', '1.2301.91.00', 200, 1, '2026-12-02T12:00:00.000Z'),
  ('fp-plataforma-v1', 'PLATAFORMA_DIGITAL', 1, 'Plataforma digital', '010301', '01.03.01', '1.1506.21.00', 290, 0, '2026-12-02T12:00:00.000Z');
INSERT INTO fiscal_cat_mappings (id, version, item_prefix, profile_code, blocked, note, created_at) VALUES
  ('fm-v1-cat01', 1, 'CAT-01', 'ENFERMAGEM', 0, 'Avaliação de enfermagem', '2026-12-02T12:00:00.000Z'),
  ('fm-v1-cat02', 1, 'CAT-02', 'ENFERMAGEM', 0, 'Curativos (CAT-02A/B)', '2026-12-02T12:00:00.000Z'),
  ('fm-v1-cat03', 1, 'CAT-03', 'ENFERMAGEM', 0, 'Medicamentos', '2026-12-02T12:00:00.000Z'),
  ('fm-v1-cat', 1, 'CAT-', 'ENFERMAGEM', 0, 'Demais CAT assistenciais (dispositivos, respiratórios, monitoramento, orientação e programas), se a natureza for validada', '2026-12-02T12:00:00.000Z'),
  ('fm-v1-prime', 1, 'PRIME', NULL, 1, 'PRIME bloqueado para emissão automática até classificação específica', '2026-12-02T12:00:00.000Z'),
  ('fm-v1-one', 1, 'ONE', NULL, 1, 'ONE (curso) bloqueado para emissão automática até classificação específica', '2026-12-02T12:00:00.000Z');
` },
  { name: '037_dicas_quinzenais', sql: `
-- 037: Dicas de prevenção quinzenais (pacote ONEMA_Premium_Final, 27 dicas nov/2026–dez/2027). Gratuitas para todos.
-- Publicação nos dias 1 e 16 (America/Sao_Paulo), somente após liberação do RT; a faixa etária editorial nunca é exibida.
-- Fotos no banco (SHA-256 conferido), carregadas no build a partir de server/content/dicas; fotos repetidas são guardadas uma vez.
CREATE TABLE tip_media (
  sha256 TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content BYTEA NOT NULL,
  created_at TEXT NOT NULL
);
-- Uma liberação por dica (chave AAAA-MM-Q): vale só para o conteúdo homologado (texto e foto); mudança exige nova liberação.
CREATE TABLE tip_releases (
  tip_key TEXT PRIMARY KEY CHECK (tip_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])-[12]$'),
  content_version TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('LIBERADA','REVOGADA')),
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT NOT NULL,
  note TEXT,
  updated_at TEXT NOT NULL
);
` },
  { name: '038_nfse_prime_one', sql: `
-- 038: NFS-e de ONEMA PRIME e ONEMA ONE (orientação contábil de 10/12/2026, aprovada pelo RT).
-- Perfil "Plataforma digital" v2 = v1 + CNAE 6311-9/00 (a v1 não é alterada). Associação v2: PRIME e ONE → Plataforma digital
-- (desbloqueados); CAT continua em Enfermagem. Versões anteriores ficam preservadas para o histórico.
ALTER TABLE fiscal_profiles ADD COLUMN cnae TEXT;
INSERT INTO fiscal_profiles (id, code, version, name, national_code, informed_code, nbs, iss_rate_bp, asaas_default, cnae, created_at) VALUES
  ('fp-plataforma-v2', 'PLATAFORMA_DIGITAL', 2, 'Plataforma digital', '010301', '01.03.01', '1.1506.21.00', 290, 0, '6311-9/00', '2026-12-10T12:00:00.000Z')
  ON CONFLICT DO NOTHING;
INSERT INTO fiscal_cat_mappings (id, version, item_prefix, profile_code, blocked, note, created_at) VALUES
  ('fm-v2-cat01', 2, 'CAT-01', 'ENFERMAGEM', 0, 'Avaliação de enfermagem', '2026-12-10T12:00:00.000Z'),
  ('fm-v2-cat02', 2, 'CAT-02', 'ENFERMAGEM', 0, 'Curativos (CAT-02A/B)', '2026-12-10T12:00:00.000Z'),
  ('fm-v2-cat03', 2, 'CAT-03', 'ENFERMAGEM', 0, 'Medicamentos', '2026-12-10T12:00:00.000Z'),
  ('fm-v2-cat', 2, 'CAT-', 'ENFERMAGEM', 0, 'Demais CAT assistenciais (dispositivos, respiratórios, monitoramento, orientação e programas), se a natureza for validada', '2026-12-10T12:00:00.000Z'),
  ('fm-v2-prime', 2, 'PRIME', 'PLATAFORMA_DIGITAL', 0, 'ONEMA PRIME — assinatura mensal (orientação contábil de 10/12/2026)', '2026-12-10T12:00:00.000Z'),
  ('fm-v2-one', 2, 'ONE', 'PLATAFORMA_DIGITAL', 0, 'ONEMA ONE — taxa da Jornada de Integração (orientação contábil de 10/12/2026)', '2026-12-10T12:00:00.000Z')
  ON CONFLICT DO NOTHING;

-- Nota fiscal ligada a um "assunto": pedido de cuidado, pagamento PRIME (cobrança) ou pagamento ONE (taxa da Jornada).
-- patient_id passa a ser o pagador (titular do documento): paciente no cuidado e no PRIME, especialista no ONE.
ALTER TABLE fiscal_invoices ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE fiscal_invoices ADD COLUMN subject_kind TEXT NOT NULL DEFAULT 'CARE_ORDER' CHECK (subject_kind IN ('CARE_ORDER','PRIME_PAYMENT','ONE_PAYMENT'));
ALTER TABLE fiscal_invoices ADD COLUMN subject_id TEXT;
UPDATE fiscal_invoices SET subject_id = order_id WHERE subject_id IS NULL;
ALTER TABLE fiscal_invoices ALTER COLUMN subject_id SET NOT NULL;
ALTER TABLE fiscal_invoices ADD CONSTRAINT uq_fiscal_invoices_subject UNIQUE (subject_kind, subject_id);
ALTER TABLE fiscal_invoices ADD CONSTRAINT ck_fiscal_invoices_care_order CHECK (subject_kind <> 'CARE_ORDER' OR order_id IS NOT NULL);
-- Uma nota por cobrança do Asaas (PRIME/ONE): repetição de webhook nunca duplica.
CREATE UNIQUE INDEX uq_fiscal_invoices_payment ON fiscal_invoices(asaas_payment_id) WHERE subject_kind <> 'CARE_ORDER';
CREATE INDEX ix_fiscal_invoices_kind ON fiscal_invoices(subject_kind);

-- Gatilho de emissão por modalidade (assistencial segue em 'nfse_trigger', MANUAL pelo RT).
-- created_at marca o início da vigência: a recuperação horária não emite para pagamentos anteriores.
INSERT INTO system_settings (key, value, created_at) VALUES
  ('nfse_trigger_prime', 'PAGAMENTO_CONFIRMADO', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('nfse_trigger_one', 'PAGAMENTO_CONFIRMADO', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  ON CONFLICT (key) DO NOTHING;
` },
  { name: '039_voucher_academy', sql: `
-- ONEMA Voucher também para a taxa da Jornada de Integração (ONEMA ONE): o uso pode ser de um pedido assistencial OU de um pedido da Academy.
ALTER TABLE voucher_redemptions ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE voucher_redemptions ADD COLUMN academy_order_id TEXT UNIQUE REFERENCES academy_payment_orders(id);
ALTER TABLE voucher_redemptions ADD CONSTRAINT ck_voucher_redemptions_target CHECK ((order_id IS NULL) <> (academy_order_id IS NULL));
-- Preço de tabela e desconto do pedido da Jornada (amount_cents continua sendo o valor efetivamente cobrado).
ALTER TABLE academy_payment_orders ADD COLUMN list_price_cents INTEGER;
ALTER TABLE academy_payment_orders ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0;
` },
  { name: '040_asaas_customer_env', sql: `
-- Cliente Asaas guardado por ambiente: ids criados no sandbox não valem na produção (e vice-versa).
ALTER TABLE users ADD COLUMN asaas_customer_env TEXT;
UPDATE users SET asaas_customer_env = 'sandbox' WHERE asaas_customer_id IS NOT NULL;
` },
  { name: '041_payout_receipts', sql: `
-- Comprovante de Recebimento de Repasse (ONEMA-FIN-REC-001): um documento por repasse pago, gerado após o aceite da especialista.
ALTER TABLE payout_entries ADD COLUMN reference TEXT UNIQUE;
CREATE TABLE payout_receipts (
  id TEXT PRIMARY KEY,
  payout_id TEXT NOT NULL UNIQUE REFERENCES payout_entries(id),
  specialist_id TEXT NOT NULL REFERENCES users(id),
  number TEXT NOT NULL UNIQUE,
  reference TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  received_date TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  accepted_by TEXT NOT NULL REFERENCES users(id),
  data_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDENTE','ENVIADO')),
  storage_key TEXT,
  content_hash TEXT,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_payout_receipts_specialist ON payout_receipts(specialist_id);
` },
  { name: '042_voucher_no_payout', sql: `
-- Cortesia integral "sem repasse": marcada pela Central/RT no voucher; o atendimento não gera repasse ao especialista.
ALTER TABLE vouchers ADD COLUMN no_payout INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN no_payout INTEGER NOT NULL DEFAULT 0;
` },
  { name: '043_billing_address', sql: `
-- Endereço de cobrança do pagador (CEP + endereço exigidos pela prefeitura na NFS-e). Selado como os demais endereços.
ALTER TABLE users ADD COLUMN billing_address_sealed TEXT;
` },
];
