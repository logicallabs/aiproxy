FROM nuwebkit-browser-base:local
COPY --from=nuwebkit /public/common/api /opt/nuwebkit/public/common/api
COPY --from=nuwebkit /public/common/js /opt/nuwebkit/public/common/js
COPY --from=nuwebkit /public/common/css /opt/nuwebkit/public/common/css
COPY --from=nuwebkit /public/common/html /opt/nuwebkit/public/common/html
COPY --from=nuwebkit /public/common/images /opt/nuwebkit/public/common/images
COPY --from=nuwebkit /public/common/vendor /opt/nuwebkit/public/common/vendor
COPY --from=nuwebkit /scripts/dev-proxy.mjs /opt/nuwebkit/scripts/dev-proxy.mjs
COPY --from=nuwebkit /scripts/xtndproxy.mjs /opt/nuwebkit/scripts/xtndproxy.mjs
RUN sed -i 's|https://unpkg.com/@panzoom/panzoom@4.6.0/dist/panzoom.min.js|/runtime/common/vendor/panzoom/4.6.0/panzoom.min.js|' /opt/nuwebkit/public/common/html/main.html
COPY docker/browser-test-runner.mjs /opt/agency/runner.mjs
USER 65534:65534
ENTRYPOINT ["node", "/opt/agency/runner.mjs"]
