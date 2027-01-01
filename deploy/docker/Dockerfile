# Images for the crewboard server, worker, runner and the runner's sandbox. Build from the repository root:
#
#   docker build -f deploy/docker/Dockerfile --target server .
#   docker build -f deploy/docker/Dockerfile --target worker .
#   docker build -f deploy/docker/Dockerfile --target runner .
#   docker build -f deploy/docker/Dockerfile --target sandbox .
#
# deploy/compose/compose.yaml builds all four. Workspace packages export TypeScript source, which
# Node.js runs by stripping types, but only outside node_modules (ADR 0015). So each image keeps
# the workspace layout: the packages it needs as source under /app/packages, reached through
# pnpm's workspace symlinks, plus a production-only node_modules.
#
# The base image is pinned by tag and multi-arch index digest, so the same image builds on amd64
# and arm64. Dependabot keeps it current. No credentials are built in: everything comes from the
# environment at run time.

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app

# Build stages only: pnpm never reaches the final images. Node.js 26 no longer bundles corepack,
# so pnpm is installed at the exact version of package.json's packageManager field.
FROM base AS build-base
ENV CI=true
RUN npm install --global pnpm@10.34.9
COPY . .

# The board's production build, which the server serves. Needs the web app's dev dependencies.
FROM build-base AS web-build
RUN pnpm install --frozen-lockfile --filter "@crewboard/web..."
RUN pnpm --filter @crewboard/web run build

# Production dependencies of each app and of the workspace packages it depends on. Workspace
# packages stay symlinks into /app/packages, so their TypeScript source runs as it does in
# development.
FROM build-base AS server-deps
RUN pnpm install --frozen-lockfile --prod --filter "@crewboard/server..."

FROM build-base AS worker-deps
RUN pnpm install --frozen-lockfile --prod --filter "@crewboard/worker..."
# The workflows are bundled here, once, not by every worker as it starts (ADR 0033).
RUN node apps/worker/src/bundle-workflows.ts /app/workflow-bundle.js

FROM build-base AS runner-deps
RUN pnpm install --frozen-lockfile --prod --filter "@crewboard/runner..."

FROM build-base AS agent-deps
RUN pnpm install --frozen-lockfile --prod --filter "@crewboard/agent..."

# Shared by every final image: production mode, run as the image's unprivileged node user. Files
# are copied as root, so the processes can read their code but not change it.
FROM base AS runtime
ENV NODE_ENV=production

# The API server, serving the board's build. The migrate job in compose.yaml uses this image too,
# with its own command. It hands runners a job's repository as a git bundle (ADR 0028), so it
# needs git, unpinned for the worker's reason below. It reads the repositories folder, created
# owned by node like the worker's, so an empty volume mounted there by either gets that ownership.
# The keys folder is closed to everyone else: the stack keeps the key capability tokens are signed
# with there (ADR 0011). It is empty in the image.
FROM runtime AS server
RUN apt-get update \
    && apt-get install --yes --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/crewboard/repos /var/lib/crewboard/keys \
    && chown node:node /var/lib/crewboard/repos /var/lib/crewboard/keys \
    && chmod 0700 /var/lib/crewboard/keys
COPY --from=server-deps /app/package.json /app/package.json
COPY --from=server-deps /app/node_modules /app/node_modules
COPY --from=server-deps /app/packages/kernel /app/packages/kernel
COPY --from=server-deps /app/packages/role-contracts /app/packages/role-contracts
COPY --from=server-deps /app/packages/domain /app/packages/domain
COPY --from=server-deps /app/packages/app /app/packages/app
COPY --from=server-deps /app/packages/db /app/packages/db
COPY --from=server-deps /app/packages/telemetry /app/packages/telemetry
COPY --from=server-deps /app/packages/git /app/packages/git
COPY --from=server-deps /app/packages/pipeline-spec /app/packages/pipeline-spec
COPY --from=server-deps /app/apps/server /app/apps/server
COPY --from=web-build /app/apps/web/dist /app/apps/web/dist
ENV CREWBOARD_WEB_ROOT=/app/apps/web/dist \
    CREWBOARD_HOST=0.0.0.0 \
    CREWBOARD_PORT=8080 \
    CREWBOARD_REPOS_DIR=/var/lib/crewboard/repos
EXPOSE 8080
USER node
# Node runs as PID 1 in exec form, so SIGTERM reaches the server's own shutdown handler.
CMD ["node", "apps/server/src/main.ts"]

# The Temporal worker. It hosts every project's git repository (ADR 0025), so it needs git. git is
# not pinned to a Debian version: security updates replace old ones in the archive, and the base
# image is pinned by digest. The repositories folder is created owned by node, the user the worker
# runs as; Docker copies that ownership into an empty named volume mounted there. ca-certificates
# lets git check the host of a repository it imports by its https address (ADR 0053).
FROM runtime AS worker
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/crewboard/repos \
    && chown node:node /var/lib/crewboard/repos
COPY --from=worker-deps /app/package.json /app/package.json
COPY --from=worker-deps /app/node_modules /app/node_modules
COPY --from=worker-deps /app/packages/kernel /app/packages/kernel
COPY --from=worker-deps /app/packages/role-contracts /app/packages/role-contracts
COPY --from=worker-deps /app/packages/domain /app/packages/domain
COPY --from=worker-deps /app/packages/pipeline-spec /app/packages/pipeline-spec
COPY --from=worker-deps /app/packages/app /app/packages/app
COPY --from=worker-deps /app/packages/db /app/packages/db
COPY --from=worker-deps /app/packages/telemetry /app/packages/telemetry
COPY --from=worker-deps /app/packages/git /app/packages/git
COPY --from=worker-deps /app/apps/worker /app/apps/worker
COPY --from=worker-deps /app/workflow-bundle.js /app/workflow-bundle.js
ENV CREWBOARD_WORKER_HEALTH_HOST=0.0.0.0 \
    CREWBOARD_WORKER_HEALTH_PORT=8081 \
    CREWBOARD_WORKFLOW_BUNDLE_PATH=/app/workflow-bundle.js \
    CREWBOARD_REPOS_DIR=/var/lib/crewboard/repos
EXPOSE 8081
USER node
# Node runs as PID 1 in exec form, so SIGTERM reaches the worker's own shutdown handler.
CMD ["node", "apps/worker/src/main.ts"]

# What the runner and its sandbox share: the runner's code, git, unpinned for the worker's reason,
# and the folder both mount for a job's workspace (ADR 0045). Only `job` belongs to node, the user
# the runner and the agent run as, so neither can put anything beside it; Docker copies both owners
# into an empty named volume mounted there.
FROM runtime AS runner-files
RUN apt-get update \
    && apt-get install --yes --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/crewboard-sandbox/job \
    && chown node:node /var/lib/crewboard-sandbox/job
COPY --from=runner-deps /app/package.json /app/package.json
COPY --from=runner-deps /app/node_modules /app/node_modules
COPY --from=runner-deps /app/packages/kernel /app/packages/kernel
COPY --from=runner-deps /app/packages/role-contracts /app/packages/role-contracts
COPY --from=runner-deps /app/packages/domain /app/packages/domain
COPY --from=runner-deps /app/packages/pipeline-spec /app/packages/pipeline-spec
COPY --from=runner-deps /app/packages/sdk /app/packages/sdk
COPY --from=runner-deps /app/packages/sim /app/packages/sim
COPY --from=runner-deps /app/packages/telemetry /app/packages/telemetry
COPY --from=runner-deps /app/packages/git /app/packages/git
COPY --from=runner-deps /app/apps/runner /app/apps/runner

# The sandbox a runner's agents and tests run in (ADR 0045). Its launcher is root in the container,
# with only the capabilities to start programs as node and to end them, and it refuses to run in a
# container set up any other way than compose.yaml does. It has the reference agent (ADR 0047) in a
# folder of its own, with only the packages that agent needs; the runner's image does not. To run
# other agents, build an image from this one that has their programs. The folder for a project's setup
# (ADR 0054) belongs to node, and Docker copies that into an empty named volume mounted there.
FROM runner-files AS sandbox
RUN mkdir -p /var/lib/crewboard-setup && chown node:node /var/lib/crewboard-setup
COPY --from=agent-deps /app/package.json /opt/crewboard-agent/package.json
COPY --from=agent-deps /app/node_modules /opt/crewboard-agent/node_modules
COPY --from=agent-deps /app/packages/kernel /opt/crewboard-agent/packages/kernel
COPY --from=agent-deps /app/packages/role-contracts /opt/crewboard-agent/packages/role-contracts
COPY --from=agent-deps /app/packages/domain /opt/crewboard-agent/packages/domain
COPY --from=agent-deps /app/apps/agent/package.json /opt/crewboard-agent/apps/agent/package.json
COPY --from=agent-deps /app/apps/agent/node_modules /opt/crewboard-agent/apps/agent/node_modules
COPY --from=agent-deps /app/apps/agent/src /opt/crewboard-agent/apps/agent/src
EXPOSE 7070
CMD ["node", "apps/runner/src/sandbox/launcher-main.ts"]

# The runner, which claims stage jobs and has agents do them (ADRs 0027, 0029). Its data folder holds
# its credential: created owned by node, the user it runs as, and closed to everyone else; Docker
# copies both into an empty named volume mounted there.
FROM runner-files AS runner
RUN mkdir -p /var/lib/crewboard-runner \
    && chown node:node /var/lib/crewboard-runner \
    && chmod 0700 /var/lib/crewboard-runner
ENV CREWBOARD_RUNNER_DATA_DIR=/var/lib/crewboard-runner
USER node
# Node runs as PID 1 in exec form, so SIGTERM reaches the runner's own shutdown handler.
CMD ["node", "apps/runner/src/main.ts"]
