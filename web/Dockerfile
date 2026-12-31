# Shadow APK Gateway — Console (Next.js 16 standalone)
# Build: docker build -f web/Dockerfile -t shadow-console ./web
# Run:   docker run -p 17321:17321 -e GATEWAY_URL=http://gateway:18473 shadow-console

FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY mini-services ./mini-services
RUN pnpm install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ARG NEXT_PUBLIC_PIPELINE_SOCKET_URL
ARG NEXT_PUBLIC_DAMRU_SOCKET_URL
ENV NEXT_PUBLIC_PIPELINE_SOCKET_URL=$NEXT_PUBLIC_PIPELINE_SOCKET_URL
ENV NEXT_PUBLIC_DAMRU_SOCKET_URL=$NEXT_PUBLIC_DAMRU_SOCKET_URL
RUN pnpm build

FROM node:24-bookworm-slim AS runner
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=17321
ENV HOSTNAME=0.0.0.0
RUN groupadd -r console && useradd -r -g console -m console
WORKDIR /app
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
RUN mkdir -p /app/data && chown -R console:console /app
USER console
EXPOSE 17321
CMD ["node", "server.js"]
