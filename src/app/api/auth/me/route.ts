import { jsonOk, requireSession } from "@/access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if (!auth.ok) {
    return auth.response;
  }

  return jsonOk({ user: auth.session.user }, 200, auth.session.requestId);
}
