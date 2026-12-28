FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /fastroom .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=build /fastroom /app/fastroom
COPY static /app/static
RUN mkdir -p /app/groups /app/data /app/recordings
EXPOSE 8443 1194/tcp 1194/udp
CMD ["/app/fastroom", "-insecure", "-http", "127.0.0.1:8443", "-udp-range", "40000-41000", "-turn", ":1194"]
