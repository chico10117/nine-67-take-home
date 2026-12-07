/**
 * Client-side data adapter for the UI (T7: live `/api/*` calls).
 *
 * Every call:
 *  - sends `credentials: "same-origin"` + `cache: "no-store"` (and JSON content-type on POST),
 *  - validates success payloads with the shared Zod contract schemas,
 *  - parses error payloads as `ApiErrorDto` (gracefully falling back when malformed),
 *  - redirects to `/login` when a protected API answers `401`.
 *
 * Server Components never use this module — they read through `@/inventory` after an
 * independent `getServerSession()` check. No business formulas live here.
 */
import { z } from "zod";
import {
  ApiErrorDtoSchema,
  ASK_QUESTION_MAX_CHARS,
  AskResponseDtoSchema,
  AskStreamEventSchema,
  CATEGORY_META,
  CATEGORY_CODES,
  DEFAULT_AS_OF_DATE,
  InventoryListResponseDtoSchema,
  LoginRequestSchema,
  POLICY_VERSION,
  SessionUserDtoSchema,
  SimulateResponseDtoSchema,
  SkuDetailDtoSchema,
  SuppliersResponseDtoSchema,
  type AskHistoryMessage,
  type AskMode,
  type AskResponseDto,
  type AskStreamEvent,
  type CategoryCode,
  type InventoryListQuery,
  type InventoryListResponseDto,
  type LoginRequest,
  type SessionUserDto,
  type SimulateRequest,
  type SimulateResponseDto,
  type SkuDetailDto,
  type SuppliersResponseDto,
} from "@/contracts";
import { formatShortDate } from "./format";

export type InventoryListParams = Partial<InventoryListQuery>;

export type LoginResult =
  | { ok: true; user: SessionUserDto }
  | { ok: false; message: string; status: number; retryAfterSeconds?: number; fieldErrors?: Partial<Record<"email" | "password", string>> };

export interface SupplierOption {
  code: string;
  name: string;
}

/** Normalised API failure surfaced to components (never contains stack traces). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(status: number, code: string, message: string, requestId: string | null, retryAfterSeconds: number | null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** Human-friendly message for any thrown value (rate limits include the wait time). */
export function describeError(error: unknown, fallback: string): string {
  if (!isApiError(error)) return fallback;
  if (error.status === 429) {
    const wait = error.retryAfterSeconds ?? 60;
    return `${error.message} Try again in ${wait} second${wait === 1 ? "" : "s"}.`;
  }
  if (error.status === 0) return fallback;
  return error.message || fallback;
}

let redirecting = false;

function redirectToLogin(): void {
  if (typeof window === "undefined" || redirecting) return;
  redirecting = true;
  const here = `${window.location.pathname}${window.location.search}`;
  const next = here && here !== "/" && !here.startsWith("/login") ? `?next=${encodeURIComponent(here)}` : "";
  window.location.assign(`/login${next}`);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const n = Number.parseInt(header, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  /** Disable the automatic `/login` redirect (used by the sign-in form itself). */
  redirectOn401?: boolean;
  signal?: AbortSignal;
}

async function request<S extends z.ZodTypeAny>(path: string, schema: S, options: RequestOptions = {}): Promise<z.infer<S>> {
  const method = options.method ?? "GET";
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: method === "POST" ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error: unknown) {
    if (isAbortError(error) || options.signal?.aborted) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Network error — check your connection and retry.", null, null);
  }

  const payload = await readJson(response);

  if (!response.ok) {
    const parsed = ApiErrorDtoSchema.safeParse(payload);
    const retryAfter = parsed.success && parsed.data.retryAfterSeconds !== undefined ? parsed.data.retryAfterSeconds : parseRetryAfter(response.headers.get("retry-after"));
    const error = new ApiError(
      response.status,
      parsed.success ? parsed.data.code : `HTTP_${response.status}`,
      parsed.success ? parsed.data.error : `Request failed (HTTP ${response.status}).`,
      parsed.success ? parsed.data.requestId : response.headers.get("x-request-id"),
      retryAfter,
    );
    if (response.status === 401 && options.redirectOn401 !== false) redirectToLogin();
    throw error;
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new ApiError(response.status, "INVALID_RESPONSE", "The server returned an unexpected response. Please retry.", response.headers.get("x-request-id"), null);
  }
  return parsed.data as z.infer<S>;
}

function toQueryString(params: InventoryListParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (key === "onlyActionable") {
      if (value === true) search.set(key, "true");
      continue;
    }
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

// ─────────────────────────────── Inventory ───────────────────────────────

export function getInventoryList(params: InventoryListParams = {}): Promise<InventoryListResponseDto> {
  return request(`/api/inventory${toQueryString(params)}`, InventoryListResponseDtoSchema);
}

/** Static category options (contract metadata); suppliers come from `/api/suppliers` via props. */
export function getCategoryOptions(): { code: CategoryCode; label: string }[] {
  return CATEGORY_CODES.map((code) => ({ code, label: CATEGORY_META[code].label }));
}

/** Resolves `null` for unknown SKUs (`404`). */
export async function getSkuDetail(sku: string): Promise<SkuDetailDto | null> {
  try {
    return await request(`/api/inventory/${encodeURIComponent(sku)}`, SkuDetailDtoSchema);
  } catch (error) {
    if (isApiError(error) && error.status === 404) return null;
    throw error;
  }
}

/** Read-only in-memory simulation. Resolves `null` for unknown SKUs (`404`). */
export async function simulateSku(sku: string, input: SimulateRequest): Promise<SimulateResponseDto | null> {
  try {
    return await request(`/api/inventory/${encodeURIComponent(sku)}/simulate`, SimulateResponseDtoSchema, { method: "POST", body: input });
  } catch (error) {
    if (isApiError(error) && error.status === 404) return null;
    throw error;
  }
}

export function getSuppliers(): Promise<SuppliersResponseDto> {
  return request("/api/suppliers", SuppliersResponseDtoSchema);
}

// ─────────────────────────────── Ask the Data ───────────────────────────────

export interface AskOptions {
  readonly history?: readonly AskHistoryMessage[];
  readonly mode?: AskMode;
  readonly signal?: AbortSignal;
}

export function askData(question: string, options: AskOptions = {}): Promise<AskResponseDto> {
  const body: Record<string, unknown> = { question: question.trim().slice(0, ASK_QUESTION_MAX_CHARS) };
  if (options.history && options.history.length > 0) body.history = options.history;
  if (options.mode) body.mode = options.mode;
  return request("/api/ask", AskResponseDtoSchema, { method: "POST", body, signal: options.signal });
}

export interface AskStreamOptions extends AskOptions {
  readonly onEvent?: (event: AskStreamEvent) => void;
  readonly signal?: AbortSignal;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

/**
 * Streams an Ask the Data response over SSE (`POST /api/ask/stream`).
 * Re-throws `AbortError` untouched when cancelled by caller `signal`.
 */
export async function askDataStream(question: string, options: AskStreamOptions = {}): Promise<AskResponseDto> {
  const body: Record<string, unknown> = { question: question.trim().slice(0, ASK_QUESTION_MAX_CHARS) };
  if (options.history && options.history.length > 0) body.history = options.history;
  if (options.mode) body.mode = options.mode;

  let response: Response;
  try {
    response = await fetch("/api/ask/stream", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  } catch (error: unknown) {
    if (isAbortError(error) || options.signal?.aborted) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Network error — check your connection and retry.", null, null);
  }

  const requestId = response.headers.get("x-request-id");

  if (!response.ok) {
    const payload = await readJson(response);
    const parsed = ApiErrorDtoSchema.safeParse(payload);
    const retryAfter =
      parsed.success && parsed.data.retryAfterSeconds !== undefined
        ? parsed.data.retryAfterSeconds
        : parseRetryAfter(response.headers.get("retry-after"));
    const error = new ApiError(
      response.status,
      parsed.success ? parsed.data.code : `HTTP_${response.status}`,
      parsed.success ? parsed.data.error : `Request failed (HTTP ${response.status}).`,
      parsed.success ? parsed.data.requestId : requestId,
      retryAfter,
    );
    if (response.status === 401) redirectToLogin();
    throw error;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json") || !response.body) {
    const payload = await readJson(response);
    const parsed = AskResponseDtoSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ApiError(response.status, "INVALID_RESPONSE", "The server returned an unexpected response. Please retry.", requestId, null);
    }
    options.onEvent?.({ type: "done", response: parsed.data });
    return parsed.data;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalResponse: AskResponseDto | null = null;
  let streamError: ApiError | null = null;

  const consumeFrame = (frame: string) => {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.length === 0 || data === "[DONE]") return;
    let raw: unknown;
    try {
      raw = JSON.parse(data) as unknown;
    } catch {
      return;
    }
    const parsed = AskStreamEventSchema.safeParse(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    options.onEvent?.(event);
    if (event.type === "done") finalResponse = event.response;
    if (event.type === "error") {
      streamError = new ApiError(
        event.code === "RATE_LIMITED" ? 429 : 500,
        event.code ?? "STREAM_ERROR",
        event.message,
        requestId,
        event.retryAfterSeconds ?? null,
      );
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        consumeFrame(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) consumeFrame(buffer);
  } catch (error: unknown) {
    if (isAbortError(error) || options.signal?.aborted) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "The response stream was interrupted. Please retry.", requestId, null);
  } finally {
    reader.releaseLock();
  }

  if (streamError) throw streamError;
  if (!finalResponse) {
    throw new ApiError(response.status, "INVALID_RESPONSE", "The assistant stream ended without a final answer. Please retry.", requestId, null);
  }
  return finalResponse;
}

// ─────────────────────────────── Auth ───────────────────────────────

const LoginResponseSchema = z.object({ user: SessionUserDtoSchema }).strict();

export async function login(input: LoginRequest): Promise<LoginResult> {
  const parsed = LoginRequestSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Partial<Record<"email" | "password", string>> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if ((key === "email" || key === "password") && !fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    return { ok: false, status: 400, message: "Please correct the highlighted fields.", fieldErrors };
  }
  try {
    const result = await request("/api/auth/login", LoginResponseSchema, { method: "POST", body: parsed.data, redirectOn401: false });
    return { ok: true, user: result.user };
  } catch (error) {
    if (isApiError(error)) {
      if (error.status === 401) return { ok: false, status: 401, message: "Invalid email or password." };
      if (error.status === 429) {
        const wait = error.retryAfterSeconds ?? 60;
        return {
          ok: false,
          status: 429,
          retryAfterSeconds: wait,
          message: `Too many failed sign-in attempts. Try again in ${wait} second${wait === 1 ? "" : "s"}.`,
        };
      }
      if (error.status === 0) return { ok: false, status: 0, message: "Network error — check your connection and try again." };
      return { ok: false, status: error.status, message: error.message || "Sign-in is temporarily unavailable. Please try again." };
    }
    return { ok: false, status: 0, message: "Sign-in is temporarily unavailable. Please try again." };
  }
}

export type LogoutResult = { ok: true } | { ok: false; message: string };

const LOGOUT_FAILED_MESSAGE = "Could not sign out. Please retry.";

/**
 * Revokes the server session (bumps `session_version`). Never throws.
 * `401` counts as success — the session is already invalid server-side.
 */
export async function logout(): Promise<LogoutResult> {
  let response: Response;
  try {
    response = await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
    });
  } catch {
    return { ok: false, message: LOGOUT_FAILED_MESSAGE };
  }
  if (response.ok || response.status === 401) return { ok: true };
  const parsed = ApiErrorDtoSchema.safeParse(await readJson(response));
  if (response.status === 429 && parsed.success) {
    const wait = parsed.data.retryAfterSeconds ?? parseRetryAfter(response.headers.get("retry-after")) ?? 60;
    return { ok: false, message: `${LOGOUT_FAILED_MESSAGE} Try again in ${wait} second${wait === 1 ? "" : "s"}.` };
  }
  return { ok: false, message: LOGOUT_FAILED_MESSAGE };
}

export const SNAPSHOT_LABEL = `As of ${formatShortDate(DEFAULT_AS_OF_DATE)} · ${POLICY_VERSION}`;
