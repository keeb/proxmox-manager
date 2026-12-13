FROM denoland/deno:debian
# The bot speaks serve's WebSocket protocol through @swamp-club/swamp-lib: no
# swamp binary, no swamp-club credential. TLS to swampctl trusts DENO_CERT.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
# Bot code, .env, the swampctl CA and state/ (delegated tokens per Discord
# user, written by !link) are bind-mounted here by deploy-bot.
WORKDIR /opt/proxmox-manager/bot
CMD ["deno", "run", "--allow-net", "--allow-env", "--allow-read", "--allow-write=/opt/proxmox-manager/bot/state", "main.ts"]
