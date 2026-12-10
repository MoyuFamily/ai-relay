// ============================================================
// AI Relay CLI — Optional Server Adapter Stubs (Zero-Dep Build)
// ============================================================
// Used only by scripts/pack-cli.mjs when building the zero-dependency npm
// package so unused Postgres / Drizzle / Vercel KV imports link cleanly
// in isolated Node environments without node_modules.

const chainProxy: any = new Proxy(() => chainProxy, {
  get: (_target, prop) => (prop === 'then' ? undefined : chainProxy),
  apply: () => chainProxy,
});

export const pgTable = () => chainProxy;
export const text = () => chainProxy;
export const timestamp = () => chainProxy;
export const integer = () => chainProxy;
export const bigint = () => chainProxy;
export const jsonb = () => chainProxy;
export const uuid = () => chainProxy;
export const boolean = () => chainProxy;
export const index = () => chainProxy;
export const uniqueIndex = () => chainProxy;

export const desc = () => chainProxy;
export const eq = () => chainProxy;
export const and = () => chainProxy;
export const gt = () => chainProxy;
export const sql = () => chainProxy;

export const drizzle = () => {
  throw new Error('PostgreSQL/Drizzle is not bundled in the standalone local CLI.');
};
export const createClient = () => {
  throw new Error('@vercel/kv is not bundled in the standalone local CLI.');
};
export const kv = null;
export default function postgresStub() {
  throw new Error('PostgreSQL is not bundled in the standalone local CLI.');
}
