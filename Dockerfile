FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
# The server speaks MCP over stdin and stdout: docker run -i -e B3IQ_API_KEY b3iq-mcp
ENTRYPOINT ["node", "bin/b3iq-mcp.js"]
