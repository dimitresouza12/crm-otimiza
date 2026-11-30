-- Limpeza dos eventos antigos e o aviso de atraso da sincronização passam a usar estes índices.
CREATE INDEX IF NOT EXISTS integration_events_received_idx ON integration_events (provider, received_at);
CREATE INDEX IF NOT EXISTS messages_created_at_idx ON messages (created_at DESC);
