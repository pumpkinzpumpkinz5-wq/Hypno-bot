# Runs the app with server.js, plus yt-dlp and ffmpeg for Pornhub links.
# Works on Railway, Fly.io, Render or any host that builds a Dockerfile.
FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
 && chmod +x /usr/local/bin/yt-dlp \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

# Hosts set PORT themselves; HOST must be 0.0.0.0 so the outside world can reach it
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080

# yt-dlp is updated on every start, since sites change and old versions stop working
CMD ["sh", "-c", "yt-dlp -U >/dev/null 2>&1; exec node server.js"]
