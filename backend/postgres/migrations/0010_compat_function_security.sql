-- P6.16C security hardening for the eight SQLite compatibility functions
-- introduced in migration 0009_sqlite_compatibility.sql.
-- Historical migration 0009 is intentionally untouched to preserve checksums.
-- Every function keeps its exact signature, language, volatility, return type
-- and behavior, stays SECURITY INVOKER, pins search_path = pg_catalog, pg_temp,
-- schema-qualifies all references, and revokes PUBLIC EXECUTE.
-- Runtime EXECUTE grants are provided by backend/scripts/postgres-roles.cjs
-- (including FOR ROLE migrator default privileges) so no role name is hardcoded.

CREATE OR REPLACE FUNCTION public.json_valid(value anyelement)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM value::pg_catalog.text::pg_catalog.jsonb;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.json_extract(value anyelement, path text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target pg_catalog.text;
BEGIN
  IF path IS NULL OR path = '' OR path = '$' THEN
    RETURN value::pg_catalog.text;
  END IF;
  target := pg_catalog.regexp_replace(path, '^\$\.?', '');
  target := pg_catalog.replace(target, '.', ',');
  RETURN (value::pg_catalog.text::pg_catalog.jsonb #>> pg_catalog.string_to_array(target, ','));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.json_type(value anyelement, path text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target pg_catalog.text;
  extracted pg_catalog.text;
BEGIN
  IF path IS NULL THEN
    target := value::pg_catalog.text;
  ELSE
    target := public.json_extract(value, path);
  END IF;
  IF target IS NULL THEN
    IF public.json_valid(value) AND (value::pg_catalog.text::pg_catalog.jsonb) IS NULL THEN RETURN 'null'; END IF;
    RETURN NULL;
  END IF;
  IF target = 'true' THEN RETURN 'true'; END IF;
  IF target = 'false' THEN RETURN 'false'; END IF;
  IF target = 'null' THEN RETURN 'null'; END IF;
  IF target ~ '^-?[0-9]+$' THEN RETURN 'integer'; END IF;
  IF target ~ '^-?[0-9]+\.[0-9]+([eE][-+]?[0-9]+)?$' THEN RETURN 'real'; END IF;
  IF pg_catalog.left(pg_catalog.ltrim(target), 1) = '{' THEN RETURN 'object'; END IF;
  IF pg_catalog.left(pg_catalog.ltrim(target), 1) = '[' THEN RETURN 'array'; END IF;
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
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULL::pg_catalog.text AS key,
         elem::pg_catalog.text AS value,
         public.json_type(elem::pg_catalog.text) AS type,
         elem::pg_catalog.text AS atom,
         ordinality::pg_catalog.int4 AS id,
         '$'::pg_catalog.text AS parent,
         ('$[' || (ordinality - 1)::pg_catalog.text || ']')::pg_catalog.text AS fullkey,
         '$'::pg_catalog.text AS path
  FROM pg_catalog.jsonb_array_elements_text(
    CASE
      WHEN value::pg_catalog.text IS NULL OR pg_catalog.btrim(value::pg_catalog.text) = '' THEN '[]'::pg_catalog.jsonb
      WHEN public.json_valid(value) THEN value::pg_catalog.text::pg_catalog.jsonb
      ELSE '[]'::pg_catalog.jsonb
    END
  ) WITH ORDINALITY AS t(elem, ordinality);
$$;

CREATE OR REPLACE FUNCTION public.strftime(format text, value anyelement)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF format = '%s' THEN
    RETURN pg_catalog.floor(EXTRACT(EPOCH FROM value::pg_catalog.timestamptz))::pg_catalog.int8::pg_catalog.text;
  END IF;
  RETURN pg_catalog.to_char(
    value::pg_catalog.timestamptz,
    pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(format, '%Y', 'YYYY'), '%m', 'MM'), '%d', 'DD')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.bool_eq_int(lhs boolean, rhs integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT lhs = (rhs <> 0);
$$;

CREATE OR REPLACE FUNCTION public.bool_ne_int(lhs boolean, rhs integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT lhs <> (rhs <> 0);
$$;

CREATE OR REPLACE FUNCTION public.int4_to_bool(value integer)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT value <> 0;
$$;

REVOKE ALL ON FUNCTION public.json_valid(anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_extract(anyelement, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_type(anyelement, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.json_each(anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.strftime(text, anyelement) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bool_eq_int(boolean, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bool_ne_int(boolean, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.int4_to_bool(integer) FROM PUBLIC;

-- Verify the hardened settings within the same transaction.
DO $$
DECLARE
  v_expected text[] := ARRAY[
    'json_valid',
    'json_extract',
    'json_type',
    'json_each',
    'strftime',
    'bool_eq_int',
    'bool_ne_int',
    'int4_to_bool'
  ];
  v_count integer;
  v_bad integer;
BEGIN
  SELECT count(*)::integer INTO v_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = ANY(v_expected);

  IF v_count <> 8 THEN
    RAISE EXCEPTION 'P6.16C compatibility function security verification failed: expected 8 functions, found %', v_count;
  END IF;

  SELECT count(*)::integer INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = ANY(v_expected)
    AND (
      p.prosecdef IS TRUE
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR p.proacl IS NULL
      OR array_to_string(p.proacl, ',') ~ '(^|,)=[Xx]/'
    );

  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'P6.16C compatibility function security verification failed: % insecure function(s)', v_bad;
  END IF;
END
$$;
