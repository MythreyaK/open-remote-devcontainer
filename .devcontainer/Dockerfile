FROM node:24.14.1-bookworm-slim

RUN apt-get update \
    && apt-get install -y git python3 \
    && echo "Done"

# passwordless-sudo, be careful with privileged or rootful containers!
# convenience only, not in CI
RUN apt-get install -y sudo nano net-tools \
    && echo "node ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/node \
    && rm -rf /var/lib/apt/lists/* \
    && echo "Done"
