/**
 * The server has exactly one user, the owner. Cloudflare Access signs them in
 * and the Worker fails closed unless the request carries this application's
 * Access identity.
 */
export function isOwner(env: Env, ctx: ExecutionContext): boolean {
  return Boolean(env.ACCESS_AUD) && ctx.access?.aud === env.ACCESS_AUD;
}
