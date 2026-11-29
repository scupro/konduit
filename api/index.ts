// Vercel entry (Edge runtime: streaming responses; usage flushes via the request's waitUntil).
// vercel.json rewrites every path to this function.
import { edgeApp, execContext } from '../src/targets/edge.js';

export const config = { runtime: 'edge' };

const env = (name: string): string | undefined => (globalThis as any).process?.env?.[name];

/** Same mechanism `@vercel/functions` uses, without the dependency. */
function vercelWaitUntil(p: Promise<unknown>) {
  const rc = (globalThis as any)[Symbol.for('@vercel/request-context')]?.get?.();
  if (rc?.waitUntil) rc.waitUntil(p);
}

export default function handler(req: Request): Promise<Response> | Response {
  return edgeApp(env, 'vercel-edge').fetch(req, {}, execContext(vercelWaitUntil) as any);
}
