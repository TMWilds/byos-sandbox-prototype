# The shim. Node runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
USER node
ENV PORT=8080 SHIM_STORE_PATH=/data/store.json
EXPOSE 8080
CMD ["node", "src/main.ts"]
