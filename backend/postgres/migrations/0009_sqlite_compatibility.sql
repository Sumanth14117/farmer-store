-- P6.4 SQLite compatibility helpers for application SQL.
-- These functions let existing application SQL run against PostgreSQL without
-- changing every query in one milestone. They are not a substitute for a full
-- semantic migration and are documented as compatibility debt.

CREATE OR REPLACE FUNCTION public.json_valid(value anyelement)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  PERFORM value::text::jsonb;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.json_extract(value anyelement, path text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  target text;
BEGIN
  IF path IS NULL OR path = '' OR path = '$' THEN
    RETURN value::text;
  END IF;
  target := regexp_replace(path, '^\\$\\.?', '');
  target := replace(target, '.', ',');
  RETURN (value::text::jsonb #>> string_to_array(target, ','));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.json_type(value anyelement, path text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  target text;
  extracted text;
BEGIN
  IF path IS NULL THEN
    target := value::text;
  ELSE
    target := public.json_extract(value, path);
  END IF;
  IF target IS NULL THEN
    IF public.json_valid(value) AND (value::text::jsonb) IS NULL THEN RETURN 'null'; END IF;
    RETURN NULL;
  END IF;
  IF target = 'true' THEN RETURN 'true'; END IF;
  IF target = 'false' THEN RETURN 'false'; END IF;
  IF target = 'null' THEN RETURN 'null'; END IF;
  IF target ~ '^-?[0-9]+$' THEN RETURN 'integer'; END IF;
  IF target ~ '^-?[0-9]+\\.[0-9]+([eE][-+]?[0-9]+)?$' THEN RETURN 'real'; END IF;
  IF left(ltrim(target), 1) = '{' THEN RETURN 'object'; END IF;
  IF left(ltrim(target), 1) = '[' THEN RETURN 'array'; END IF;
  RETURN 'text';
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.json_each(value anyelement)
RETURNS TABLE (
  key text,
  value text,
  type text,
  atom text,
  id integer,
  parent text,
  fullkey text,
  path text
)
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NULL::text AS key,
         elem::text AS value,
         public.json_type(elem::text) AS type,
         elem::text AS atom,
         ordinality::integer AS id,
         '$'::text AS parent,
         ('$[' || (ordinality - 1)::text || ']')::text AS fullkey,
         '$'::text AS path
  FROM jsonb_array_elements_text(
    CASE
      WHEN value::text IS NULL OR btrim(value::text) = '' THEN '[]'::jsonb
      WHEN public.json_valid(value) THEN value::text::jsonb
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS t(elem, ordinality);
$$;

CREATE OR REPLACE FUNCTION public.strftime(format text, value anyelement)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF format = '%s' THEN
    RETURN FLOOR(EXTRACT(EPOCH FROM value::timestamptz))::bigint::text;
  END IF;
  RETURN to_char(
    value::timestamptz,
    replace(replace(replace(format, '%Y', 'YYYY'), '%m', 'MM'), '%d', 'DD')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.bool_eq_int(lhs boolean, rhs integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lhs = (rhs <> 0);
$$;

CREATE OR REPLACE FUNCTION public.bool_ne_int(lhs boolean, rhs integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lhs <> (rhs <> 0);
$$;



REVOKE ALL ON FUNCTION public.json_valid(anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_extract(anyelement, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_type(anyelement, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_each(anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.strftime(text, anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bool_eq_int(boolean, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bool_ne_int(boolean, integer) FROM PUBLIC;

-- Runtime EXECUTE grants are applied after migration by backend/scripts/postgres-roles.cjs
-- (and through its FOR ROLE migrator default privileges), so this migration does not
-- require a pre-existing runtime role on a fresh database.
CREATE OR REPLACE FUNCTION public.int4_to_bool(value integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT value <> 0;
$$;

REVOKE ALL ON FUNCTION public.int4_to_bool(integer) FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_cast
    WHERE castsource = 'integer'::regtype AND casttarget = 'boolean'::regtype
  ) THEN
    CREATE CAST (integer AS boolean)
      WITH FUNCTION public.int4_to_bool(integer)
      AS IMPLICIT;
  END IF;
END;
$$;
