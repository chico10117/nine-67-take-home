import { type Sql, type TransactionSql } from "postgres";
import { z } from "zod";
import { DEFAULT_POLICY, OpenPoLineDtoSchema, type OpenPoLineDto } from "@/contracts";
import { diffDaysIso } from "@/planning";

export type InventorySql = Sql | TransactionSql;

interface OpenLineRow {
  product_id: string;
  supplier_id: string;
  open_line: unknown;
}

export async function readOpenPoLines(
  sql: InventorySql,
  tenantId: string,
  asOfDate: string,
  productIds: readonly string[] | null = null,
) {
  // Reconstruct point-in-time open PO lines strictly from orders placed and receipts posted
  // before `asOfDate` so lines completed on/after `asOfDate` remain intact during replay.
  const rows = await sql<OpenLineRow[]>`
    SELECT l.product_id, o.supplier_id, jsonb_build_object(
      'poNumber', o.po_number, 'lineNumber', l.line_number,
      'supplierCode', s.supplier_code, 'supplierName', s.name,
      'sku', p.sku, 'orderDate', o.order_date,
      'originalPromiseDate', l.original_promise_date, 'confirmedEtaDate', l.confirmed_eta_date,
      'orderedUnits', l.ordered_units, 'receivedUnits', r.received_before,
      'remainingUnits', l.ordered_units - r.received_before, 'unitCostCents', l.unit_cost_cents,
      'isCancellable', l.is_cancellable, 'receipts', r.receipts
    ) AS open_line
    FROM purchase_order_lines l
    JOIN purchase_orders o ON (o.tenant_id, o.id) = (l.tenant_id, l.purchase_order_id)
    JOIN suppliers s ON (s.tenant_id, s.id) = (o.tenant_id, o.supplier_id)
    JOIN products p ON (p.tenant_id, p.id) = (l.tenant_id, l.product_id)
    LEFT JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'receiptId', id, 'receiptDate', receipt_date, 'receivedUnits', received_units
      ) ORDER BY receipt_date, id), '[]') AS receipts,
      COALESCE(sum(received_units), 0)::int AS received_before
      FROM po_receipts
      WHERE tenant_id = l.tenant_id AND po_line_id = l.id AND receipt_date < ${asOfDate}::date
    ) r ON true
    WHERE l.tenant_id = ${tenantId}
      AND l.status <> 'cancelled'
      AND o.order_date < ${asOfDate}::date
      AND r.received_before < l.ordered_units
      AND (${productIds}::uuid[] IS NULL OR l.product_id = ANY(${productIds}::uuid[]))
    ORDER BY l.original_promise_date, o.po_number, l.line_number
  `;

  const baseSchema = OpenPoLineDtoSchema.omit({
    isLate: true, daysLate: true, effectiveEtaDate: true, isUncertainOverdue: true,
  });
  return rows.map(({ product_id, supplier_id, open_line }) => {
    const base = baseSchema.parse(open_line);
    const eta = base.confirmedEtaDate ?? base.originalPromiseDate;
    const daysLate = Math.max(0, diffDaysIso(base.originalPromiseDate, asOfDate));
    const line: OpenPoLineDto = {
      ...base,
      effectiveEtaDate: eta >= asOfDate ? eta : null,
      isUncertainOverdue: daysLate > 0 && eta < asOfDate,
      isLate: daysLate > 0,
      daysLate,
    };
    return { productId: product_id, supplierId: supplier_id, line };
  });
}

const supplierHistorySchema = z.object({
  supplier_id: z.string().uuid(),
  completed_lead_days: z.array(z.number().int()),
  avg_lead_days: z.number().nullable(),
  std_lead_days: z.number().nullable(),
  otd_numerator: z.number().int().nonnegative(),
  otd_denominator: z.number().int().nonnegative(),
  avg_delay_days: z.number().nonnegative(),
}).strict();

export async function readSupplierHistory(sql: InventorySql, tenantId: string, asOfDate: string) {
  const rows = await sql`
    WITH history AS (
      SELECT o.supplier_id,
        CASE WHEN l.status = 'received' AND l.completed_date < b.as_of
          THEN l.completed_date - o.order_date END AS lead_days,
        l.original_promise_date >= b.as_of - ${DEFAULT_POLICY.otdWindowDays}::int
          AND l.original_promise_date < b.as_of AS due,
        l.status = 'received' AND l.received_units = l.ordered_units
          AND l.completed_date <= l.original_promise_date AS on_time,
        greatest(0, CASE WHEN l.status = 'received' AND l.completed_date < b.as_of
          THEN l.completed_date ELSE b.as_of END - l.original_promise_date) AS delay_days
      FROM purchase_order_lines l
      JOIN purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.purchase_order_id
      CROSS JOIN (SELECT ${asOfDate}::date AS as_of) b
      WHERE l.tenant_id = ${tenantId} AND o.order_date < b.as_of AND l.status <> 'cancelled'
    )
    SELECT supplier_id,
      COALESCE(array_agg(lead_days ORDER BY lead_days) FILTER (WHERE lead_days IS NOT NULL), '{}') AS completed_lead_days,
      avg(lead_days)::float8 AS avg_lead_days,
      stddev_samp(lead_days)::float8 AS std_lead_days,
      count(*) FILTER (WHERE due AND on_time)::int AS otd_numerator,
      count(*) FILTER (WHERE due)::int AS otd_denominator,
      COALESCE(avg(delay_days) FILTER (WHERE due AND delay_days > 0), 0)::float8 AS avg_delay_days
    FROM history
    GROUP BY supplier_id
  `;
  return new Map(z.array(supplierHistorySchema).parse(rows).map((row) => [row.supplier_id, row]));
}
