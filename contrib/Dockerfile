# The server of tjorch with its command line and its web interface, for a host on which no agents work. They work on other
# machines and need more than this: there is no git in it, no Python, no compiler and no agent.
# compose.yaml beside this builds it and has everything around it; docs/setup.md says how to begin.

FROM node:24 AS build
RUN npm install --global pnpm@10
WORKDIR /tjorch
COPY . .
# The only thing that would be compiled is node-pty, and that is for machines with agents.
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm build && pnpm --filter tjorch deploy --legacy --prod --no-optional /app

FROM node:24-slim
COPY --from=build /app /app
RUN ln -s /app/bin/tjorch /usr/local/bin/tjorch
USER node
WORKDIR /home/node
# A new volume for this directory begins with what is in it here.
RUN tjorch setup --agents elsewhere
ENTRYPOINT ["/app/bin/ended-for-memory"]
CMD ["tjorch", "serve"]
