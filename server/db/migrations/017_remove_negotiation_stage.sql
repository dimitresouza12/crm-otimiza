-- A etapa "Negociação" sai do funil de todas as empresas. Os leads que estavam nela voltam para "Proposta enviada"
-- (a etapa anterior); se a empresa não tiver essa etapa, vão para a última etapa aberta que sobrar.
-- Idempotente: sem etapa "Negociação" aberta, não faz nada. Mexe só nos funis que tinham a etapa.
DO $$
DECLARE
  s record;
  target uuid;
BEGIN
  FOR s IN SELECT id, pipeline_id FROM pipeline_stages WHERE name = 'Negociação' AND kind = 'open' LOOP
    SELECT id INTO target FROM pipeline_stages
      WHERE pipeline_id = s.pipeline_id AND name = 'Proposta enviada' AND id <> s.id ORDER BY position LIMIT 1;
    IF target IS NULL THEN
      SELECT id INTO target FROM pipeline_stages
        WHERE pipeline_id = s.pipeline_id AND kind = 'open' AND id <> s.id ORDER BY position DESC LIMIT 1;
    END IF;
    -- Sem nenhuma outra etapa aberta não há para onde mover os leads: deixa como está.
    CONTINUE WHEN target IS NULL;

    UPDATE opportunities SET stage_id = target WHERE stage_id = s.id;
    UPDATE chatbot_rules SET stage_id = target WHERE stage_id = s.id;
    DELETE FROM pipeline_stages WHERE id = s.id;

    -- Renumera sem colidir com UNIQUE(pipeline_id, position): primeiro afasta, depois numera de 1 em diante.
    UPDATE pipeline_stages SET position = position + 1000 WHERE pipeline_id = s.pipeline_id;
    WITH ranked AS (SELECT id, row_number() OVER (ORDER BY position) AS n FROM pipeline_stages WHERE pipeline_id = s.pipeline_id)
    UPDATE pipeline_stages ps SET position = ranked.n FROM ranked WHERE ranked.id = ps.id;
  END LOOP;
END $$;
