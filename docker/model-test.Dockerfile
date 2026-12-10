FROM node:22-alpine
WORKDIR /opt/nuwebkit
COPY --from=nuwebkit /api ./api
COPY --from=nuwebkit /js/messaging.js ./js/messaging.js
COPY docker/model-test-runner.mjs /opt/runner.mjs
RUN printf '{"type":"module"}\n' > package.json
USER 65534:65534
ENTRYPOINT ["node", "/opt/runner.mjs"]
