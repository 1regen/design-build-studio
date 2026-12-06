FROM python:3.12-slim-bookworm AS assets
WORKDIR /build
COPY release.json prepare_runtime.py ./
RUN python prepare_runtime.py /build/runtime

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=assets /build/runtime /app/runtime
COPY hosted/ /app/hosted/
COPY release.json traffic-budget.mjs /app/
COPY start.sh /app/start.sh
RUN command -v setpriv
ENV NODE_ENV=production STUDIO_PUBLIC_RUNTIME=/app/runtime STUDIO_HOSTED_DATA=/var/data/studio STUDIO_RELEASE_RECORD=/app/release.json STUDIO_TRAFFIC_MODULE=/app/traffic-budget.mjs
ENV STUDIO_PUBLIC_ALIAS=https://studio.oneregeneration.life
CMD ["sh", "/app/start.sh"]
