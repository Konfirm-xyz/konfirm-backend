// The one place that decides whether this process may use dev-only
// conveniences (default session secrets, deployer-key signing, Swagger UI,
// non-secure cookies, localhost fallbacks). Only an explicit
// NODE_ENV=development or NODE_ENV=test opts in. Unset, misspelled, "staging",
// "preview" — anything else — is treated as production, so a forgotten
// variable fails closed instead of silently disabling security checks.
export function isDevOrTest(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
}

export function isProductionLike(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isDevOrTest(env);
}
