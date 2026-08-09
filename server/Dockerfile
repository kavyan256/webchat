# syntax=docker/dockerfile:1

# ---- build stage ----
FROM golang:1.22-alpine AS build
WORKDIR /src

COPY . ./
# Resolve deps and generate go.sum during the build, so nothing needs Go installed
# on the host. (For faster rebuilds later you can commit go.sum and split this step.)
RUN go mod tidy
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -o /out/steamchat-server .

# ---- runtime stage ----
# distroless: tiny, no shell, runs as non-root.
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/steamchat-server /steamchat-server
ENV PORT=8080
EXPOSE 8080
# The binary checks itself (distroless has no shell/curl).
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/steamchat-server", "-health"]
ENTRYPOINT ["/steamchat-server"]
