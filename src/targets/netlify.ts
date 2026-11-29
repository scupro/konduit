// Netlify Edge Function entry (Deno runtime, streaming supported).
// Bundled by `npm run build:netlify` into netlify/edge-functions/konduit.js (Deno cannot
// resolve the ".js -> .ts" import specifiers used in the source, so we ship one bundled file).
import { edgeApp, execContext } from './edge.js';

declare const Netlify: { env: { get(name: string): string | undefined } };

export default (req: Request, context: { waitUntil?: (p: Promise<unknown>) => void }) =>
  edgeApp((n) => Netlify.env.get(n), 'netlify-edge').fetch(req, {}, execContext(context?.waitUntil?.bind(context)) as any);

export const config = { path: '/*' };
