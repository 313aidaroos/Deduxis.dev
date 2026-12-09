// Change note (Claude, Sep 2026): Sign-in required, rate limited. See docs/LAUNCH_NOTES.md.
// Change note (2026-12-09): text chat tries free providers before Anthropic. See lib/ai/cixy-llm.ts.
import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/guard";
import { cixyUnavailableReply } from "@/lib/apixis-cixy";
import { DEDUXIS_CIXY_FREE_SYSTEM, DEDUXIS_CIXY_SYSTEM } from "@/lib/deduxis-cixy";
import {
  CixyLlmError,
  cixyComplete,
  cixyLlmConfigured,
  cixySystemsForCall,
  cixyTranscriptIsSensitive,
} from "@/lib/ai/cixy-llm";

export const maxDuration = 60;

const ANTHROPIC_CHAT_MODEL = "claude-sonnet-4-5";

export async function POST(req: NextRequest) {
  const access = await guard({ route: "chat", max: 40 });
  if (!access.ok) return access.response;
  try {
    if (!cixyLlmConfigured()) {
      return NextResponse.json(
        { error: "Cixy is not available right now." },
        { status: 503 },
      );
    }

    const body = await req.json();
    const incoming = Array.isArray(body?.messages) ? body.messages : [];
    const messages = incoming.flatMap(
      (message: { role?: unknown; content?: unknown }) => {
        if (message?.role !== "user" && message?.role !== "assistant") return [];
        if (typeof message.content !== "string") return [];
        return [{ role: message.role, content: message.content }];
      },
    );
    const sensitive = cixyTranscriptIsSensitive(messages);

    const result = await cixyComplete({
      ...cixySystemsForCall(DEDUXIS_CIXY_SYSTEM, DEDUXIS_CIXY_FREE_SYSTEM),
      messages,
      maxTokens: 1024,
      sensitive,
      anthropicModel: ANTHROPIC_CHAT_MODEL,
    });

    return NextResponse.json({ message: result.text });
  } catch (error) {
    // Out of credit, rate limited or down: a calm sentence, never the vendor's error text.
    const status = error instanceof CixyLlmError ? error.status : null;
    console.error("Chat API error:", status, error instanceof Error ? error.name : "error");
    const fallback = cixyUnavailableReply(status);
    return NextResponse.json(
      { error: fallback.reply, message: fallback.reply, code: "cixy_unavailable" },
      { status: fallback.status },
    );
  }
}
