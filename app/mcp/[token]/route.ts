import { NextRequest } from 'next/server';
import { notAllowed, serveMail } from '@/lib/bridge-http';

// agent-bridge MCP server (lib/bridge.ts) for claude.ai and Cowork custom connectors: the agent token is the last
// path segment, because those connectors cannot send a static Authorization header. Keep the URL secret.
export async function POST(request: NextRequest, ctx: { params: Promise<{ token: string }> }) {
    const { token } = await ctx.params;
    return serveMail(request, token);
}
export const GET = notAllowed;
export const DELETE = notAllowed;

export const maxDuration = 60; // wait_for_reply holds a call up to 25 s
