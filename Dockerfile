# ---------- deps ----------
FROM node:24-alpine AS deps
WORKDIR /app
# .npmrc MUST be copied with the manifests: it is what makes this lockfile
# installable (legacy-peer-deps=true — see the file for the next-auth/nodemailer
# peer mismatch it resolves), and the lockfile was generated WITH it, so npm ci
# without it re-derives the tree, finds webpack's subtree missing from the lock
# and refuses to install. Omitting this line broke EVERY image build of this
# repository for three weeks — nothing caught it because no CI job builds the
# image and host-side `npm ci` always has .npmrc sitting next to it. `ci.yml`'s
# docker job builds the deps stage now, so the next omission fails in CI.
COPY package.json package-lock.json .npmrc ./
RUN npm ci

# ---------- runtime-deps ----------
# The dependency tree the WORKER artifact ships.
#
# The worker/scripts image cannot use a plain `npm ci --omit=dev` tree: its
# entrypoint is `npx tsx scripts/worker.ts`, the maintenance loop runs
# `npx tsx scripts/{rollover,expire,remind}.ts`, and the MIGRATE service runs
# `npx prisma migrate deploy` — tsx and the Prisma CLI are RUNTIME tools here
# (they are devDependencies only because the web image never needs them). So the
# stage used to copy the deps stage's full install, test toolchain and all.
#
# That made the registry-pushed image the one place the tree's open advisories
# actually lived: vitest + tinypool (2 critical, prototype-pollution → RCE) and
# vite (8 advisories) are dev-only packages at these pins, and `npm audit
# --omit=dev` — the gate that certifies "the runtime tree is clean" — measures
# the LOCKFILE's production scope, in which they do not appear. "0 runtime
# vulnerabilities" was therefore true of a tree nobody deploys, while the
# artifact operators are told to keep old tags of carried the vulnerable one.
#
# What is removed below is exactly the test/report toolchain: nothing in lib/,
# scripts/ or app/ imports any of it (tsx runs on esbuild, which stays; the
# Prisma CLI stays for the migrate service). The removal happens in its OWN
# stage, not in the worker stage, because deleting files after they were copied
# leaves them in the earlier layer — the trap the web/worker comments below
# describe for `docker save`. The worker stage copies THIS filesystem, so the
# packages are in no layer of the shipped image.
#
# The worker image gate (ci.yml and scripts/ci-local.sh) asserts every name
# here is absent, so a future dependency that reintroduces one of them as a
# RUNTIME package fails the build loudly instead of silently re-bloating the
# artifact with advisories no gate measures.
# Pass 63 adds @rollup/* and picomatch. They are build-time dependencies of
# @sentry/nextjs's webpack plugin (it uses rollup-commonjs to wrap the SDK's
# modules), so nothing in lib/, scripts/ or app/ imports either at runtime, and
# the only files that name @sentry/nextjs on the server are instrumentation.ts
# and sentry.*.config.ts — all deleted from this image. They still sit in the
# LOCKFILE's production scope (picomatch has GHSA-fc5q-39xc-vjpf, high, with no
# patched release published), so the audit gate cannot clear them by itself;
# the gate's documented exception is valid only while both shipped images
# assert these names absent, which is why they are removed HERE and asserted in
# ci.yml / ci-local.sh. The web image never traced them (verified: only Next's
# own vendored next/dist/compiled/picomatch is present, not this package).
FROM deps AS runtime-deps
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
RUN rm -rf \
      node_modules/vitest node_modules/@vitest \
      node_modules/vite node_modules/vite-node node_modules/tinypool \
      node_modules/playwright node_modules/playwright-core node_modules/@playwright \
      node_modules/@rollup node_modules/picomatch

# ---------- builder ----------
FROM node:24-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# The site origin is read at BUILD time by everything Next prerenders: the
# OpenGraph/twitter tags' metadataBase (app/layout.tsx) is baked into the HTML of
# every static page. Without it `next build` writes the http://localhost:3000
# fallback, so a deployment served share previews pointing at the operator's own
# machine. It can only arrive as a build ARG: `.dockerignore` deliberately keeps
# `.env*` out of the build context.
#
# REQUIRED, asserted explicitly below. The old comment claimed an ARG-less build
# failed with `TypeError: Invalid URL`; by pass 53 that was no longer true —
# siteBase() falls back to http://localhost:3000 and next-auth's parseUrl()
# accepts an empty value — so `docker build --target web .` succeeded and baked
# localhost OpenGraph metadata into the image. The explicit test makes the
# documented requirement real instead of a comment. The compose files pass it
# from the same variable their runtime anchors require; the pipeline passes it
# explicitly.
ARG NEXTAUTH_URL=""
ENV NEXTAUTH_URL=$NEXTAUTH_URL
RUN test -n "$NEXTAUTH_URL" || (echo "[build] NEXTAUTH_URL build arg is required (docker build --build-arg NEXTAUTH_URL=https://your-domain ...)" >&2; exit 1)
# The browser-side Sentry DSN is a BUILD-time value too (instrumentation-client.ts
# is compiled into the client bundle; a runtime env var is far too late). There
# was no ARG for it and `.dockerignore` keeps `.env*` out of the context, so it
# had no path into a container build at all: every containerised deployment ran
# without client error reporting while the server side reported normally.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT=""
ENV NEXT_PUBLIC_SENTRY_ENVIRONMENT=$NEXT_PUBLIC_SENTRY_ENVIRONMENT
ARG NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE=""
ENV NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE=$NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE
# NOTE (source maps): there is deliberately no SENTRY_AUTH_TOKEN build argument
# here. An ARG is NOT a secret — the value is recorded verbatim in the image's
# history (`docker history --no-trunc`) and in every `docker save` / registry
# tarball, which is the opposite of what this repository's install docs tell
# operators to keep around. It was also inert: next.config.mjs gates the Sentry
# wrapper on SENTRY_DSN, which no build in this file sets, so nothing was ever
# uploaded and the only thing the ARG achieved was putting a live org token on
# the image. Symbolication needs a BuildKit secret mount
# (`RUN --mount=type=secret,id=sentry_auth_token …`) plus a build-time DSN;
# until that is wired, an image build produces no source maps, and the
# `sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN }` gate in
# next.config.mjs keeps a NON-Docker build (where both are in the environment)
# from shipping the original TypeScript instead.
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build

# ---------- web (Next standalone) ----------
FROM node:24-alpine AS web
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
# COPY and PRUNE in ONE layer, deliberately — this is what makes the prune real.
# A `COPY …` followed by `RUN rm -rf …` removes the files from the CONTAINER but
# not from the image: the copy layer is still there, and `docker save`, a
# registry pull or an old tag (`image-gen-web:prev`, which docs/server-setup.md
# tells operators to keep) hands it over intact. Verified against this file: with
# the two-layer shape, a planted .env and docs/ came out of the exported layer
# even though `docker run … ls` did not show them; with the bind-mount copy
# below, they appear in NO layer at all. The mount is read-only and still
# filtered by .dockerignore (a planted .env never entered it).
#
# What it keeps out, and why it matters here: `next build` traces from the whole
# project root — lib/storage.ts builds a cwd-relative path from
# LOCAL_STORAGE_DIR (default `data/files`) — so the standalone output drags in
# whatever sat next to the source: docs/, tests/, e2e/, designs/ (internal notes
# and past-vulnerability history). It also copies the env files it loaded into
# .next/standalone unconditionally (writeStandaloneDirectory), so a build run
# from a working tree that has a real .env bakes NEXTAUTH_SECRET / DATABASE_URL /
# S3 keys into the image as plaintext. data/, backups/ and public/generated are
# removed for the same reason they are .dockerignore'd: runtime output that must
# never leave this host. `.dockerignore` is the primary defence; this is
# belt-and-braces so the image does not depend on that one file staying correct.
# Only things the running server never reads are removed — public/templates,
# public/showcase, prisma/, server.js, node_modules and .next all stay. perf/ is
# in both lists because the sprint tooling left a LIVE session cookie in
# perf/bench/session.json (the bench's Playwright storage state) next to raw
# measurements; it is dev tooling, not runtime input.
#
# The TYPESCRIPT SOURCES (pass 32) are the same class one layer up: prerender
# source maps make the tracer keep lib/, scripts/, app/, components/ and the
# root config files as-is, so the image shipped lib/ledger.ts (whose comments
# name every fixed weakness and its pass), scripts/ci-local.sh and backup.sh
# (the operator runbooks), the dev/test configs and proxy.ts — none of it read
# at runtime and none of it named by any assertion. What actually runs is
# compiled: server.js requires `next` + .next/server/*, and instrumentation and
# the middleware are compiled into .next/server/instrumentation.js and
# middleware.js. Probed by booting this exact pruned tree (`node server.js`
# against the compose database: /api/health 200, /login 200). next.config.mjs
# goes too: standalone server.js carries the config INLINE
# (__NEXT_PRIVATE_STANDALONE_CONFIG), which is why the file being absent does
# not matter — it was verified in that boot. prisma/seed.ts and tsconfig.json
# are host/CI-only (seed runs from the checkout, tsx only runs in the WORKER
# image, which keeps both). The worker stage is untouched: it is the image whose
# runbook needs lib/ and scripts/.
#
# chown -R at the end because a bind-mount copy brings the builder stage's
# root:root along; the app runs as `node` (see USER below).
#
# The `/.` suffix on the public/ and prisma/ copies is load-bearing: the
# standalone tree already contains both directories (Next traces them), and
# `cp -a SRC DST` with DST already existing copies SRC *into* it — producing
# public/public and prisma/prisma, ~13 MB of duplicated layer content plus a
# second URL space where the landing assets resolve again. Docker's `COPY`
# merged directory contents, which is what the pre-pass25 shape did; `SRC/.`
# restores exactly that, and it also creates DST when a future standalone tree
# does NOT trace the directory, so both shapes stay correct.
RUN --mount=type=bind,from=builder,source=/app,target=/b \
    cp -a /b/.next/standalone/. ./ \
 && mkdir -p ./.next \
 && cp -a /b/.next/static ./.next/static \
 && cp -a /b/public/. ./public \
 && cp -a /b/prisma/. ./prisma \
 && rm -rf \
      .env .env.* prisma/.env prisma/.env.* \
      docs tests e2e designs data backups public/generated perf \
      lib scripts app components \
      instrumentation.ts instrumentation-client.ts \
      next.config.mjs proxy.ts \
      sentry.server.config.ts sentry.edge.config.ts \
      vitest.config.ts vitest.setup.ts playwright.config.ts \
      tsconfig.json prisma/seed.ts \
      ./*.md docker-compose*.yml Caddyfile Dockerfile \
      *.db *.db-journal prisma/*.db prisma/*.db-journal \
      ./*.tsbuildinfo \
 && find . -path ./node_modules -prune -o -type f \
      \( -name .env -o -name '.env.*' -o -name '*.db' -o -name '*.db-journal' -o -name '*.sqlite' -o -name '*.sqlite3' \) \
      -exec rm -f {} \; \
 && chown -R node:node /app
# Never run as root: a compromise (sharp/libvips, a dependency) must not get
# uid 0 inside the container.
USER node
EXPOSE 3000
CMD ["node", "server.js"]

# ---------- worker / scripts (full runtime) ----------
FROM node:24-alpine AS worker
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
# CJK fonts so sharp/SVG text (baked "AI 生成" watermark) renders in containers
RUN apk add --no-cache fontconfig font-noto-cjk ffmpeg
# runtime-deps, not deps (pass 49): the test toolchain is stripped there so the
# shipped artifact carries no package with an open advisory that
# `npm audit --omit=dev` (a LOCKFILE-scope gate) cannot see. tsx and the Prisma
# CLI survive that stage — they are what this image executes.
COPY --from=runtime-deps --chown=node:node /app/node_modules ./node_modules
# Same single-layer rule as the web stage: `COPY . .` + a separate `RUN rm -rf`
# leaves everything the prune "removed" inside the copy layer, which is exactly
# the artifact a registry push or `docker save` carries off the host. The bind
# mount is the build context, filtered by .dockerignore.
RUN --mount=type=bind,source=.,target=/ctx \
    cp -a /ctx/. /app/ \
 && rm -rf \
      .env .env.* prisma/.env prisma/.env.* \
      docs tests e2e designs data backups public perf research \
      ./*.md docker-compose*.yml Caddyfile Dockerfile \
      .github .npmrc .gitignore .dockerignore \
      .vscode .idea .claude .cursor .zcode *.swp \
      *.db *.db-journal prisma/*.db prisma/*.db-journal \
      ./*.tsbuildinfo \
      app components next.config.mjs proxy.ts instrumentation.ts instrumentation-client.ts \
      sentry.server.config.ts sentry.edge.config.ts vitest.config.ts vitest.setup.ts \
      playwright.config.ts tsconfig.json next-env.d.ts prisma/seed.ts \
 && find . -path ./node_modules -prune -o -type f \
      \( -name .env -o -name '.env.*' -o -name '*.db' -o -name '*.db-journal' -o -name '*.sqlite' -o -name '*.sqlite3' \) \
      -exec rm -f {} \; \
 && chown -R node:node /app
RUN npx prisma generate
# `prisma generate` runs AFTER the .env prune above and writes a fresh client
# whose config loads ../../../.env at import — so the worker artifact would
# re-gain the dotenv reader pass 38 closed for the web tree (pass 39). Apply the
# same rewrite the web postbuild applies, and fail the build on an unrecognised
# shape. (scripts/ survives this stage's prune: the worker runs from it.)
RUN node scripts/prisma-dotenv.mjs node_modules/.prisma/client
# Why the worker image is the one that matters most: it is what a registry push
# or `docker save` carries off the host, and it is what operators are told to
# keep old tags of. Without the prune above it ships docs/ (the full history of
# every fixed weakness, plus the provider cost/pricing research),
# docs/compliance/, tests/, e2e/, designs/ and the root markdown. None of it is
# read at runtime: the worker needs package.json, node_modules, prisma/, lib/
# and scripts/ only, and prisma/seed.ts's designs/ read is a CI/host-only path.
# The compose files and Caddyfile go for the same reason README.md does — they
# describe the deployment — and `.env*` in the list is what protects the build
# host, since a compose file that survived into the image is also where a live
# S3 key pasted into an override would be readable. perf/ carries the sprint's
# bench scripts and reports, and perf/bench/session.json is a live session
# cookie — see the web stage's note.
# The dot-entries (pass 30) are the same class by another door: they are in the
# build context, no prune list ever named them, and none of the artifact
# assertions enumerated them — so `.github/workflows/ci.yml` (the deploy
# invariants and the published CI secret tests/pass13 deliberately treats as
# public) shipped in every worker image while the assertion could never fail on
# it. `.npmrc` is only needed by `npm ci` in the deps stage, which has already
# run; the removal is safe for `npx prisma generate` (local engine, no registry
# consult) and for the runtime `npx tsx` (local binary).
# The editor/agent state (pass 31) is that class's third door, and the one
# .gitignore hides from every repo-shaped check: `.vscode`/`.idea` are expected
# to exist on a working machine and routinely carry pasted tokens in
# settings.json/launch.json/workspace.xml. .dockerignore now filters them from
# the context too; this list is what covers a build path that bypasses that
# file, and both artifact gates assert them.
USER node
CMD ["npx", "tsx", "scripts/worker.ts"]
