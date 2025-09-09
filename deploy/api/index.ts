// Vercel Edge wrapper
// Reuse the edge proxy's fetch handler.
// Vercel Edge expects a default function(Request): Response|Promise<Response>
import proxy from "../../src/edge-proxy.ts"

export const config = { runtime: 'edge' }

export default function handler(request: Request) {
  return (proxy as any).fetch(request)
}
