FROM node:22-slim
WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
# Full deps, not --omit=dev — `npm start` runs the TypeScript source
# directly via ts-node (see package.json), the exact same execution path
# every local run and CI's `tsc --noEmit` already validate. A separate
# compiled dist/ production path would be new, untested territory.
RUN npm ci

COPY --chown=node:node . .
RUN chown -R node:node /app

USER node

# Security-relevant: anything other than development/test is treated as
# production (src/common/runtime-env.ts), but set it explicitly so logs,
# Sentry and the boot checks agree on what this image is.
ENV NODE_ENV=production

# PORT is injected by the hosting platform at runtime — src/main.ts already
# reads process.env.PORT with a local-dev fallback.
# Runs node directly (same command as the `start` script) so node is PID 1 and
# receives SIGTERM; npm does not reliably forward signals to its child.
# Keep in sync with the `start` script and railway.json's startCommand.
CMD ["node", "-r", "ts-node/register", "-r", "tsconfig-paths/register", "src/main.ts"]
