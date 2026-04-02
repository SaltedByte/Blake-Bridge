FROM golang:1.24-bookworm AS build

RUN apt-get update && apt-get install -y \
    pkg-config libopus-dev libopusfile-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src

COPY go.mod ./
RUN go mod download

COPY main.go ./
RUN go mod tidy

RUN CGO_ENABLED=1 GOOS=linux go build -o /out/blake-bridge ./main.go

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y \
    ca-certificates libopus0 libopusfile0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build /out/blake-bridge /usr/local/bin/blake-bridge

CMD ["blake-bridge"]
