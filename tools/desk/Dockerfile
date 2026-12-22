# syntax=docker/dockerfile:1
# Image for the paper desk. The build context MUST be the repo root so the workspace and its lockfile
# resolve; docker-compose.yml sets `context: ../..`.
# Bun installs and bundles, node runs; the final stage holds one file and no package manager.
FROM node:24.24.0-slim AS build

# Bun is the package manager of the build stage only, copied from its pinned official image.
COPY --from=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 /usr/local/bin/bun /usr/local/bin/bun
RUN mkdir -p /repo && chown node:node /repo
WORKDIR /repo
USER node

COPY --chown=node:node package.json bunfig.toml bun.lock ./
COPY --chown=node:node .github/actions/setup/check-install.mjs ./.github/actions/setup/

# All members' package.json are needed for Bun to resolve the lockfile.
COPY --chown=node:node packages ./packages
COPY --chown=node:node framework ./framework
COPY --chown=node:node bots ./bots
COPY --chown=node:node tools ./tools
RUN cache="$(mktemp -d)" && BUN_INSTALL_CACHE_DIR="$cache" bun install --frozen-lockfile --ignore-scripts \
    && node .github/actions/setup/check-install.mjs && rm -rf "$cache"
RUN bun run --cwd tools/desk build

FROM node:24.24.0-slim
RUN mkdir -p /state && chown node:node /state \
    && rm -r /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
USER node
COPY --from=build /repo/tools/desk/dist/desk.mjs ./

# Each desk keeps its state and journal in a directory here, on a volume in production.
VOLUME /state
ENTRYPOINT ["node", "/app/desk.mjs"]
CMD ["paper", "/state/normal"]
