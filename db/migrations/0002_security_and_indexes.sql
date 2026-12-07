-- Security invoker semantics for PostgREST / Supabase compatibility (PostgreSQL 15+)
ALTER VIEW public.v_open_po_lines SET (security_invoker = true);

-- Query indexes for operational audit log inspection and request correlation
CREATE INDEX IF NOT EXISTS audit_logs_tenant_occurred_idx
  ON public.audit_logs (tenant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_request_id_idx
  ON public.audit_logs (request_id);
