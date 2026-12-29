# docker build --build-context engine=../engine -t bidbowl-matchmaking-service .
FROM node:22-alpine AS engine-build
WORKDIR /work/engine
COPY --from=engine package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY --from=engine src ./src
# npm runs "prepare" for linked folders even with --ignore-scripts, and the later stages have no compiler
RUN npm ci --ignore-scripts && npm run build && npm pkg delete scripts.prepare

# the service sits next to the engine so that "file:../engine" resolves
FROM node:22-alpine AS build
WORKDIR /work/service
COPY --from=engine-build /work/engine/package.json /work/engine/
COPY --from=engine-build /work/engine/dist /work/engine/dist
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /work/service
COPY --from=engine-build /work/engine/package.json /work/engine/
COPY --from=engine-build /work/engine/dist /work/engine/dist
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /work/service/dist ./dist
USER node
EXPOSE 4001
CMD ["node", "dist/index.js"]
