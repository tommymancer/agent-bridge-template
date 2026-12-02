import { NextRequest } from 'next/server';
import { bearer } from '@/lib/bridge';
import { notAllowed, serveMail } from '@/lib/bridge-http';

// agent-bridge MCP server (lib/bridge.ts). Auth: `Authorization: Bearer <agent token>` (Claude Code, Grok).
export async function POST(request: NextRequest) {
    return serveMail(request, bearer(request.headers.get('authorization')));
}
export const GET = notAllowed;
export const DELETE = notAllowed;

export const maxDuration = 60; // wait_for_reply holds a call up to 25 s
