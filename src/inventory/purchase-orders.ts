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
  const rows = await sql<OpenLineRow[]>`
    SELECT l.product_id, l.supplier_id, jsonb_build_object(
      'poNumber', l.po_number, 'lineNumber', l.line_number,
      'supplierCode', l.supplier_code, 'supplierName', l.supplier_name,
      'sku', l.sku, 'orderDate', l.order_date,
      'originalPromiseDate', l.original_promise_date, 'confirmedEtaDate', l.confirmed_eta_date,
      'orderedUnits', l.ordered_units, 'receivedUnits', l.received_units - r.future_units,
      'remainingUnits', l.remaining_units + r.future_units, 'unitCostCents', l.unit_cost_cents,
      'isCancellable', l.is_cancellable, 'receipts', r.receipts
    ) AS open_line
    FROM v_open_po_lines l
    LEFT JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'receiptId', id, 'receiptDate', receipt_date, 'receivedUnits', received_units
      ) ORDER BY receipt_date, id) FILTER (WHERE receipt_date < ${asOfDate}::date), '[]') AS receipts,
      COALESCE(sum(received_units) FILTER (WHERE receipt_date >= ${asOfDate}::date), 0) AS future_units
      FROM po_receipts
      WHERE tenant_id = l.tenant_id AND po_line_id = l.po_line_id
    ) r ON true
    WHERE l.tenant_id = ${tenantId} AND l.order_date < ${asOfDate}::date
      AND (${productIds}::uuid[] IS NULL OR l.product_id = ANY(${productIds}::uuid[]))
    ORDER BY l.original_promise_date, l.po_number, l.line_number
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
