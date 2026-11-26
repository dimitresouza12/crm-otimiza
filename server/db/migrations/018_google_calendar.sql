-- Google Agenda: uma conexão por empresa (o dono liga a conta uma vez) e os agendamentos feitos pelo CRM.
-- O agendamento existe mesmo sem Google ligado; com Google ligado, vira também um evento na agenda escolhida.
CREATE TABLE IF NOT EXISTS google_calendar_connections (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  google_email text NOT NULL,
  refresh_token_encrypted text NOT NULL,
  calendar_id text NOT NULL DEFAULT 'primary',
  calendar_name text,
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  opportunity_id uuid REFERENCES opportunities(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'consulta' CHECK (kind IN ('consulta', 'exame', 'reuniao', 'outro')),
  title text,
  notes text,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'canceled')),
  google_event_id text,
  google_sync_error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS appointments_company_start_idx ON appointments(company_id, starts_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS appointments_opportunity_idx ON appointments(opportunity_id) WHERE status = 'scheduled';
