FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /fastroom .

FROM alpine:3.21
ARG INSTALL_LIBREOFFICE=false
RUN apk add --no-cache ca-certificates tzdata poppler-utils ffmpeg \
 && if [ "$INSTALL_LIBREOFFICE" = "true" ]; then apk add --no-cache libreoffice-impress font-noto-arabic; fi \
 && addgroup -g 1000 -S fastroom \
 && adduser -u 1000 -S -G fastroom fastroom
WORKDIR /app
COPY --from=build /fastroom /app/fastroom
COPY static /app/static
RUN mkdir -p /app/groups /app/data /app/recordings \
 && chown -R fastroom:fastroom /app
USER fastroom
ENV FASTROOM_HTTP=:8443
EXPOSE 8443/tcp 1194/tcp 1194/udp 40000-41000/udp
CMD ["sh", "-c", "exec /app/fastroom -insecure -http \"${FASTROOM_HTTP}\" -udp-range 40000-41000 -turn :1194"]
