-- Milestone 3A: ensure pgcrypto is available for trigger functions that use gen_random_bytes
CREATE EXTENSION IF NOT EXISTS pgcrypto;