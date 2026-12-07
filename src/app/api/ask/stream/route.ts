import { createAskStreamPostHandler } from "@/questions";
import { getInventoryAskDataPort } from "../port";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

export const POST = createAskStreamPostHandler({ dataPort: getInventoryAskDataPort });
