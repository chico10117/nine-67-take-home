import { describe, expect, it, vi } from "vitest";
import { ASK_HISTORY_MAX_MESSAGES, ASK_HISTORY_MESSAGE_MAX_CHARS, ASK_QUESTION_MAX_CHARS, type AskStreamEvent } from "@/contracts/ask";
import { FIXTURE_INVENTORY_ITEMS, FIXTURE_SNAPSHOT_SUMMARY, FIXTURE_SUPPLIERS } from "@/contracts/fixtures";
import type { InventoryListItemDto } from "@/contracts/inventory";
import {
  READONLY_SQL_MAX_CHARS,
  coerceSqlCell,
  validateReadonlySql,
} from "@/inventory/readonly-sql";
import { buildInitialInput, runGroundedAssistant } from "@/questions/assistant";
import { answerQuestion } from "@/questions/service";
import { aggregateInventory, allocateReorderBudget, buildToolRegistry, capToolOutput, sqlEvidence } from "@/questions/tools";
import type { AskDataPort } from "@/questions/types";

function sseResponse(frames: readonly unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function makeItem(overrides: Partial<InventoryListItemDto>): InventoryListItemDto {
  const base = FIXTURE_INVENTORY_ITEMS[0]!;
  return { ...base, ...overrides };
}

function makePort(extra: Partial<AskDataPort> = {}): AskDataPort {
  return {
    async getSnapshotSummary() {
      return FIXTURE_SNAPSHOT_SUMMARY;
    },
    async listAllSnapshotItems() {
      return FIXTURE_INVENTORY_ITEMS;
    },
    async getSkuDetail() {
      return null;
    },
    async getSuppliersSummary() {
      return FIXTURE_SUPPLIERS;
    },
    async getChannelPerformance() {
      return { days: 365, asOfDate: FIXTURE_SNAPSHOT_SUMMARY.asOfDate, category: null, channels: [] };
    },
    async loadProductFactsBySku() {
      return null;
    },
    async loadProductFactsForSupplier() {
      return [];
    },
    async searchSkuCandidates() {
      return [];
    },
    async searchSupplierCandidates() {
      return [];
    },
    ...extra,
  };
}

describe("validateReadonlySql — adversarial static sandbox", () => {
  it("allows clean analytical SELECT / WITH queries, optional trailing semicolon, and keywords inside string literals", () => {
    const allowed = [
      "SELECT sku, name FROM products ORDER BY sku LIMIT 10",
      "SELECT sku FROM public.products WHERE name = 'Drop Leaf Table';",
      "SELECT sku FROM products WHERE description LIKE '%users%' AND name <> 'It''s a Delete Test'",
      `WITH monthly AS (
         SELECT date_trunc('month', sale_date)::date AS month, channel, SUM(net_revenue_cents) AS revenue_cents
         FROM daily_sales_channel
         GROUP BY 1, 2
       )
       SELECT month, channel, revenue_cents FROM monthly ORDER BY month DESC, channel`,
      "SELECT p.sku, s.supplier_code FROM public.products p JOIN public.v_open_po_lines s ON s.sku = p.sku LIMIT 20",
      "SELECT to_char(date_trunc('month', sale_date), 'Mon YYYY') AS month, SUM(net_revenue_cents) FILTER (WHERE channel = 'retail') AS retail_cents, EXTRACT(DOW FROM sale_date) AS dow FROM daily_sales_channel GROUP BY 1, 3 ORDER BY 1 DESC",
      "SELECT sku, ROW_NUMBER() OVER (PARTITION BY category ORDER BY standard_cost_cents DESC) AS rnk, CAST(standard_cost_cents AS numeric(12, 2)) / 100.0 AS cost_usd FROM products LIMIT 10",
      "SELECT sku, TRIM(BOTH ' ' FROM name) AS clean_name FROM products LIMIT 5",
    ];
    for (const sql of allowed) {
      const res = validateReadonlySql(sql);
      expect(res.ok, sql).toBe(true);
      if (res.ok) expect(res.sql.endsWith(";")).toBe(false);
    }
  });

  it("rejects stacked statements, comments, dollar-quoting, escape/unicode literals, control bytes, and oversized SQL", () => {
    const rejected = [
      "",
      "   ;  ",
      "SELECT 1; SELECT 2",
      "SELECT 1;;",
      "SELECT sku FROM products -- trailing comment",
      "SELECT /* inline */ sku FROM products",
      "SELECT $$hello$$",
      "SELECT $tag$hello$tag$",
      "SELECT $1 FROM products",
      "SELECT E'\\x75sers' FROM products",
      "SELECT U&'users' FROM products",
      "SELECT \"us\"\"ers\" FROM products",
      "SELECT sku FROM products\u0000",
      `SELECT '${"a".repeat(READONLY_SQL_MAX_CHARS)}'`,
      "SELECT sku FROM products WHERE name = 'unterminated",
    ];
    for (const sql of rejected) {
      expect(validateReadonlySql(sql).ok, sql).toBe(false);
    }
  });

  it("rejects DML, DDL, transaction control, locking, EXPLAIN, INTO, system catalogs, and auth/restricted tables", () => {
    const rejected = [
      "INSERT INTO products (sku) VALUES ('X')",
      "UPDATE products SET name = 'x'",
      "DELETE FROM products",
      "MERGE INTO products USING suppliers ON false WHEN NOT MATCHED THEN DO NOTHING",
      "DROP TABLE products",
      "ALTER TABLE products ADD COLUMN x int",
      "TRUNCATE products",
      "CREATE TABLE x (id int)",
      "GRANT SELECT ON products TO PUBLIC",
      "REVOKE SELECT ON products FROM meridian_ai_reader",
      "COPY products TO STDOUT",
      "CALL something()",
      "DO 'BEGIN END'",
      "SET statement_timeout = 0",
      "RESET ALL",
      "SHOW server_version",
      "EXPLAIN SELECT * FROM products",
      "SELECT sku INTO temp_copy FROM products",
      "SELECT sku FROM products FOR UPDATE",
      "SELECT sku FROM products FOR SHARE",
      "WITH x AS (DELETE FROM products RETURNING id) SELECT * FROM x",
      "SELECT email, password_hash FROM users",
      'SELECT * FROM "users"',
      "SELECT * FROM tenants",
      "SELECT * FROM rate_buckets",
      "SELECT * FROM audit_logs",
      "SELECT * FROM schema_migrations",
      "SELECT revoke_user_sessions('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000')",
      "SELECT * FROM pg_catalog.pg_tables",
      "SELECT * FROM information_schema.tables",
      "SELECT pg_sleep(5)",
      "SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)",
      "SELECT current_setting('app.tenant_id', true)",
      "SELECT * FROM auth.users",
      "SELECT * FROM vault.secrets",
      "SELECT * FROM pg_temp.sneaky",
      "SELECT * FROM other_schema.products",
      "SELECT * FROM db.other.products",
      // Positive-allowlist blocks SQL-executing built-ins, unqualified catalogs, comma-joins, DoS expanders, and JSONB blobs
      "SELECT * FROM ts_stat('SELECT set_config(''app.tenant_id'', ''00000000-0000-0000-0000-000000000001'', true)::text')",
      "SELECT ts_stat('SELECT ''a''::tsvector')",
      "SELECT query_to_xml_and_xmlschema('SELECT 1', true, true, '')",
      "SELECT table_to_xml('products', true, true, '')",
      "SELECT relname FROM pg_class LIMIT 5",
      "SELECT proname FROM pg_proc LIMIT 5",
      "SELECT p.sku, c.relname FROM products p, pg_class c LIMIT 5",
      "SELECT p.sku FROM products p, users u LIMIT 5",
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 10) SELECT n FROM r",
      "SELECT * FROM products p, LATERAL (SELECT 1) x",
      "WITH x AS (TABLE products) SELECT * FROM x",
      "SELECT string_agg(description, ',') FROM products",
      "SELECT array_agg(sku) FROM products",
      "SELECT jsonb_agg(sku) FROM products",
      "SELECT repeat('a', 1000000) FROM products LIMIT 1",
      "SELECT * FROM generate_series(1, 1000000)",
      "SELECT detail_json FROM sku_metrics LIMIT 1",
      "SELECT summary_json FROM planning_snapshots LIMIT 1",
      "SELECT 'users'::regclass",
      "SELECT public.lower(sku) FROM products LIMIT 1",
      'SELECT "count"(*) FROM products',
      "SELECT X'6162' FROM products LIMIT 1",
    ];
    for (const sql of rejected) {
      expect(validateReadonlySql(sql).ok, sql).toBe(false);
    }
  });

  it("coerces SQL cells safely without NaN or huge blobs", () => {
    expect(coerceSqlCell(null)).toBeNull();
    expect(coerceSqlCell(Number.NaN)).toBeNull();
    expect(coerceSqlCell(Number.POSITIVE_INFINITY)).toBeNull();
    expect(coerceSqlCell(BigInt(42))).toBe(42);
    expect(coerceSqlCell(BigInt("99999999999999999999"))).toBe("99999999999999999999");
    expect(coerceSqlCell("125000")).toBe(125000);
    expect(coerceSqlCell(new Date("2026-12-07T00:00:00.000Z"))).toBe("2026-12-07");
    expect(String(coerceSqlCell("x".repeat(300))).length).toBeLessThanOrEqual(160);
    expect(String(coerceSqlCell({ a: "y".repeat(300) })).length).toBeLessThanOrEqual(200);
  });
});

describe("aggregateInventory, allocateReorderBudget & sqlEvidence", () => {
  const sampleItems: InventoryListItemDto[] = [
    makeItem({
      sku: "SKU-A",
      category: "kitchen_cookware",
      categoryLabel: "Kitchen & Cookware",
      recommendedAction: "reorder",
      priorityScore: 80,
      priorityScoreRounded: 80,
      firstDeficitDay: 8,
      exposure30dCents: 3_000_000, // $30k exposure
      recommendedOrderCashCents: 3_000_000, // $30k cash -> 1.00 ratio
      excessValueCents: 0,
      excessUnits: 0,
      lateUnits: 100,
      availableUnits: 50,
    }),
    makeItem({
      sku: "SKU-B",
      category: "bath_linens",
      categoryLabel: "Bath & Linens",
      recommendedAction: "reorder",
      priorityScore: 70,
      priorityScoreRounded: 70,
      firstDeficitDay: 12,
      exposure30dCents: 2_400_000, // $24k exposure
      recommendedOrderCashCents: 1_200_000, // $12k cash -> 2.00 ratio (best!)
      excessValueCents: 0,
      excessUnits: 0,
      lateUnits: 0,
      availableUnits: 40,
    }),
    makeItem({
      sku: "SKU-C",
      category: "bath_linens",
      categoryLabel: "Bath & Linens",
      recommendedAction: "reorder",
      priorityScore: 60,
      priorityScoreRounded: 60,
      firstDeficitDay: 20,
      exposure30dCents: 1_500_000, // $15k exposure
      recommendedOrderCashCents: 1_500_000, // $15k cash -> 1.00 ratio
      excessValueCents: 500_000,
      excessUnits: 25,
      lateUnits: 0,
      availableUnits: 120,
    }),
    makeItem({
      sku: "SKU-HOLD",
      category: "kitchen_cookware",
      categoryLabel: "Kitchen & Cookware",
      recommendedAction: "hold",
      priorityScore: 0,
      priorityScoreRounded: 0,
      firstDeficitDay: null,
      exposure30dCents: 0,
      recommendedOrderCashCents: 500_000,
      excessValueCents: 2_000_000,
      excessUnits: 90,
      lateUnits: 0,
      availableUnits: 500,
    }),
  ];

  it("computes exact integer-cent grouped rollups without pagination loss", () => {
    const res = aggregateInventory(sampleItems, { groupBy: "category" });
    expect(res.matchedSkus).toBe(4);
    expect(res.totals.exposure30dCents).toBe(6_900_000);
    expect(res.totals.excessValueCents).toBe(2_500_000);
    expect(res.totals.lateUnits).toBe(100);
    expect(res.groups.map((g) => g.key)).toEqual(["bath_linens", "kitchen_cookware"]);
    expect(res.groups[0]?.exposure30dCents).toBe(3_900_000);
    expect(res.groups[1]?.excessValueCents).toBe(2_000_000);
  });

  it("allocates cash budget deterministically, skipping oversized orders without stopping", () => {
    // Budget $30k: picks SKU-B ($12k, ratio 2.0), skips SKU-A ($30k > $18k left), picks SKU-C ($15k <= $18k left)!
    const res = allocateReorderBudget(sampleItems, { budgetDollars: 30_000, objective: "exposure_per_dollar" });
    expect(res.candidates).toBe(3); // excludes SKU-HOLD
    expect(res.selected.map((p) => p.item.sku)).toEqual(["SKU-B", "SKU-C"]);
    expect(res.skipped.map((p) => p.item.sku)).toEqual(["SKU-A"]);
    expect(res.totalSpentCents).toBe(2_700_000);
    expect(res.remainingCents).toBe(300_000);
    expect(res.exposureCoveredCents).toBe(3_900_000);
  });

  it("formats currency/percent columns and links SKU / SUP rows in sqlEvidence", () => {
    const ev = sqlEvidence(
      ["sku", "revenue_cents", "gm_pct", "units"],
      [{ sku: "SKU-DTC-HERO", revenue_cents: 1234500, gm_pct: 60.5, units: 42 }],
      "2026-12-07",
    );
    expect(ev.columns.map((c) => c.kind)).toEqual(["text", "currency", "percent", "number"]);
    expect(ev.rows[0]?.href).toBe("/skus/SKU-DTC-HERO");
  });
});

describe("runGroundedAssistant — streaming Responses API loop", () => {
  it("streams single-turn conversational answers with reasoning low, store: false, and no empty table", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        { type: "response.output_text.delta", delta: "**Hi — I am the Meridian Morning Inventory Assistant.** " },
        { type: "response.output_text.delta", delta: "Ask me about stockouts, excess cash, or supplier delays." },
        { type: "response.completed", response: { output: [] } },
      ]);
    });
    const events: AskStreamEvent[] = [];
    const res = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_hi",
      question: "who are you?",
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort(),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn,
      onEvent: (e) => events.push(e),
    });

    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe("gpt-6.2-sol");
    expect(requests[0]?.reasoning).toEqual({ effort: "low" });
    expect(requests[0]?.store).toBe(false);
    expect(requests[0]?.stream).toBe(true);
    expect(requests[0]).not.toHaveProperty("previous_response_id");
    expect(events.filter((e) => e.type === "delta")).toHaveLength(2);
    if (res.ok && res.response.status === "answered") {
      expect(res.response.parserModel).toBe("gpt-6.2-sol");
      expect(res.response.columns).toEqual([]);
      expect(res.response.rows).toEqual([]);
      expect(res.response.toolTrace).toEqual([]);
      expect(res.response.narrative).toContain("Meridian Morning Inventory Assistant");
      expect(res.response.headline).toBe("Hi — I am the Meridian Morning Inventory Assistant.");
    }
  });

  it("accumulates function_call + function_call_output explicitly across rounds without previous_response_id", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const sqlSpy = vi.fn(async () => ({
      ok: true as const,
      sql: "SELECT channel, SUM(net_revenue_cents) AS revenue_cents FROM daily_sales_channel GROUP BY channel",
      columns: ["channel", "revenue_cents"],
      rows: [
        { channel: "retail", revenue_cents: 5_200_000_000 },
        { channel: "dtc", revenue_cents: 2_800_000_000 },
      ],
      rowCount: 2,
      truncated: false,
      durationMs: 14,
    }));

    let round = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      round += 1;
      if (round === 1) {
        return sseResponse([
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              call_id: "call_sql_1",
              name: "run_readonly_sql",
              arguments: JSON.stringify({
                purpose: "Retail vs DTC revenue",
                sql: "SELECT channel, SUM(net_revenue_cents) AS revenue_cents FROM daily_sales_channel GROUP BY channel",
              }),
            },
          },
          { type: "response.completed", response: { output: [] } },
        ]);
      }
      return sseResponse([
        { type: "response.output_text.delta", delta: "**Retail generated $52.00M and DTC $28.00M.**" },
        { type: "response.completed", response: { output: [] } },
      ]);
    });

    const events: AskStreamEvent[] = [];
    const res = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_sql",
      question: "Show revenue by channel",
      history: [{ role: "user", content: "Morning!" }],
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort({ runReadonlySql: sqlSpy }),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn,
      onEvent: (e) => events.push(e),
    });

    expect(res.ok).toBe(true);
    expect(sqlSpy).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toHaveProperty("previous_response_id");
    expect(requests[1]?.store).toBe(false);
    const round2Input = requests[1]?.input as Array<Record<string, unknown>>;
    expect(round2Input.map((item) => item.type ?? item.role)).toEqual([
      "user",
      "user",
      "function_call",
      "function_call_output",
    ]);
    expect(events.some((e) => e.type === "tool" && e.trace.tool === "run_readonly_sql" && Boolean(e.trace.sql))).toBe(true);
    if (res.ok && res.response.status === "answered") {
      expect(res.usedSql).toBe(true);
      expect(res.toolCount).toBe(1);
      expect(res.response.rows).toHaveLength(2);
      expect(res.response.toolTrace?.[0]?.sql).toContain("daily_sales_channel");
    }
  });

  it("registers run_readonly_sql only when dataPort.runReadonlySql is present", () => {
    expect(buildToolRegistry(makePort()).some((t) => t.name === "run_readonly_sql")).toBe(false);
    expect(
      buildToolRegistry(
        makePort({
          runReadonlySql: async () => ({ ok: false, sql: null, error: "x", hint: null, durationMs: 0 }),
        }),
      ).some((t) => t.name === "run_readonly_sql"),
    ).toBe(true);
  });

  it("caps tool calls at 5 per turn and forces tool_choice: 'none' on the final summary round", async () => {
    const requests: Array<Record<string, unknown>> = [];
    let callIdx = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (body.tool_choice === "none") {
        return new Response(
          JSON.stringify({
            output: [{ type: "message", content: [{ type: "output_text", text: "**Summary after 5 tool checks.**" }] }],
          }),
          { status: 200 },
        );
      }
      callIdx += 1;
      return new Response(
        JSON.stringify({
          output: [
            {
              type: "function_call",
              call_id: `call_${callIdx}`,
              name: "get_snapshot_overview",
              arguments: "{}",
            },
          ],
        }),
        { status: 200 },
      );
    });

    const res = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_cap",
      question: "Keep checking snapshot overview",
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort(),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn,
    });

    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(6);
    expect(requests[5]?.tool_choice).toBe("none");
    if (res.ok) expect(res.toolCount).toBe(5);
  });

  it("answers 'who are you?' warmly offline without an empty table", async () => {
    const res = await answerQuestion({
      tenantId: "tenant-1",
      requestId: "req_offline_hi",
      question: "who are you?",
      dataPort: makePort(),
      env: { ...process.env, OPENAI_API_KEY: "" },
    });
    expect(res.response.status).toBe("answered");
    expect(res.meta.parserSource).toBe("local_rule");
    if (res.response.status === "answered") {
      expect(res.response.narrative).toContain("Meridian Home Goods");
      expect(res.response.columns).toEqual([]);
      expect(res.response.rows).toEqual([]);
    }
  });

  it("rejects truncated SSE (response.incomplete), silent EOF, and incomplete JSON responses", async () => {
    const cases: typeof fetch[] = [
      async () => sseResponse([
        { type: "response.output_text.delta", delta: "**Partial cut-off sentence" },
        { type: "response.incomplete", response: { status: "incomplete", output: [] } },
      ]),
      async () => sseResponse([
        { type: "response.output_text.delta", delta: "**Dropped before completed event" },
      ]),
      async () => new Response(
        JSON.stringify({
          status: "incomplete",
          output: [{ type: "message", content: [{ type: "output_text", text: "**Partial JSON" }] }],
        }),
        { status: 200 },
      ),
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const res = await runGroundedAssistant({
        tenantId: "tenant-1",
        requestId: `req_inc_${i}`,
        question: "who are you?",
        snapshot: FIXTURE_SNAPSHOT_SUMMARY,
        dataPort: makePort(),
        env: { ...process.env, OPENAI_API_KEY: "sk-test" },
        fetchFn: cases[i],
        onEvent: i < 2 ? () => {} : undefined,
      });
      expect(res.ok, `case ${i}`).toBe(false);
      if (!res.ok) expect(res.reason).toBe("invalid_response");
    }
  });

  it("rejects fabricated dollar figures on 0-tool turns, while allowing static $80M or history figures", async () => {
    const fabricated = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_fab",
      question: "How much exposure do we have?",
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort(),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn: async () => new Response(
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "**Exposure is $987,654 today.**" }] }],
        }),
        { status: 200 },
      ),
    });
    expect(fabricated.ok).toBe(false);

    const staticOk = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_80m",
      question: "who are you?",
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort(),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn: async () => new Response(
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "**I am the analyst for this $80M home goods brand.**" }] }],
        }),
        { status: 200 },
      ),
    });
    expect(staticOk.ok).toBe(true);
    if (staticOk.ok && staticOk.response.status === "answered") {
      expect(staticOk.response.assumptions[0]).toContain("no database rows were queried");
    }
  });

  it("pairs excess parallel function calls beyond the 5-tool limit with tool_budget_reached outputs and marks truncated SQL", async () => {
    const requests: Array<Record<string, unknown>> = [];
    let round = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      round += 1;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            status: "completed",
            output: Array.from({ length: 6 }, (_, idx) => ({
              type: "function_call",
              call_id: `batch_${idx + 1}`,
              name: idx === 0 ? "run_readonly_sql" : "get_snapshot_overview",
              arguments: idx === 0 ? JSON.stringify({ purpose: "sample", sql: "SELECT sku FROM products" }) : "{}",
            })),
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "**Done with first 5 calls.**" }] }],
        }),
        { status: 200 },
      );
    });
    const res = await runGroundedAssistant({
      tenantId: "tenant-1",
      requestId: "req_batch",
      question: "Check everything",
      snapshot: FIXTURE_SNAPSHOT_SUMMARY,
      dataPort: makePort({
        runReadonlySql: async () => ({
          ok: true,
          sql: "SELECT sku FROM products",
          columns: ["sku"],
          rows: [{ sku: "SKU-DTC-HERO" }],
          rowCount: 1,
          truncated: true,
          durationMs: 5,
        }),
      }),
      env: { ...process.env, OPENAI_API_KEY: "sk-test" },
      fetchFn,
    });
    expect(res.ok).toBe(true);
    const r2Input = requests[1]?.input as Array<Record<string, unknown>>;
    const outputs = r2Input.filter((item) => item.type === "function_call_output");
    expect(outputs).toHaveLength(6);
    expect(String(outputs[5]?.output)).toContain("tool_budget_reached");
    if (res.ok && res.response.status === "answered") {
      expect(res.toolCount).toBe(5);
      expect(res.response.totalIsTruncated).toBe(true);
    }
  });

  it("caps capToolOutput strictly by UTF-8 byte length on multibyte and quote-heavy payloads", () => {
    const payload = { text: '🔥"quoted"€'.repeat(5_000) };
    const capped = capToolOutput(payload, 1_024);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(1_024);
    expect(() => JSON.parse(capped)).not.toThrow();
  });
});

describe("buildInitialInput — model input honours the shared Ask limits", () => {
  it("passes full-length question and history through and keeps only the last N messages", () => {
    const history = Array.from({ length: ASK_HISTORY_MAX_MESSAGES + 2 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `${i}`.padEnd(ASK_HISTORY_MESSAGE_MAX_CHARS + 50, "h"),
    }));
    const input = buildInitialInput("q".repeat(ASK_QUESTION_MAX_CHARS + 50), history);
    expect(input).toHaveLength(ASK_HISTORY_MAX_MESSAGES + 1);
    const last = input[input.length - 1] as { role: string; content: string };
    expect(last.role).toBe("user");
    expect(last.content).toHaveLength(ASK_QUESTION_MAX_CHARS);
    for (const item of input.slice(0, -1) as { content: string }[]) {
      expect(item.content).toHaveLength(ASK_HISTORY_MESSAGE_MAX_CHARS);
    }
    expect((input[0] as { content: string }).content.startsWith("2")).toBe(true);
  });
});
