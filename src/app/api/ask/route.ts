import { createAskPostHandler } from "@/questions";
import { getInventoryAskDataPort } from "./port";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

export const POST = createAskPostHandler({ dataPort: getInventoryAskDataPort });
