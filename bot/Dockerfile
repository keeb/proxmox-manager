FROM denoland/deno:debian
# The bot only shells out to `swamp`, a thin client of swampctl (swamp serve);
# it needs TLS roots and nothing else.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY swamp /usr/local/bin/swamp
RUN chmod +x /usr/local/bin/swamp
