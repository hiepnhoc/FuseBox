# Fusebox (HiBox) for Fly.io: the published release binary on Debian 12, plus an
# entrypoint that writes the first config.yaml onto the /data volume.
#
# Build args:
#   FUSEBOX_REPO     GitHub repo whose releases are used
#   FUSEBOX_VERSION  "latest" (newest release, pre-releases included) or a tag
#                    such as v0.14.0-hibox.1
#
# "latest" is resolved when the layer is built, so pass --no-cache (deploy.sh
# does) to pick up a release published after the last deploy.

FROM debian:12-slim AS fetch
ARG FUSEBOX_REPO=hiepnhoc/FuseBox
ARG FUSEBOX_VERSION=latest
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) target=x86_64-unknown-linux-gnu ;; \
      arm64) target=aarch64-unknown-linux-gnu ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    tag="$FUSEBOX_VERSION"; \
    if [ "$tag" = latest ]; then \
      tag="$(curl -fsSL -H 'Accept: application/vnd.github+json' \
               "https://api.github.com/repos/$FUSEBOX_REPO/releases?per_page=1" \
             | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n1)"; \
    fi; \
    case "$tag" in v*) ;; *) echo "could not resolve a release of $FUSEBOX_REPO" >&2; exit 1 ;; esac; \
    asset="fusebox-$tag-$target.tar.gz"; \
    base="https://github.com/$FUSEBOX_REPO/releases/download/$tag"; \
    mkdir /dl /out; cd /dl; \
    curl -fsSL --retry 3 -O "$base/$asset"; \
    curl -fsSL --retry 3 -O "$base/SHA256SUMS"; \
    grep -F " $asset" SHA256SUMS | sha256sum -c -; \
    tar -xzf "$asset"; \
    install -m 0755 "$(find . -type f -name fusebox | head -n1)" /out/fusebox; \
    /out/fusebox --version

FROM debian:12-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=fetch /out/fusebox /usr/local/bin/fusebox
COPY --chmod=755 entrypoint.sh /usr/local/bin/fusebox-entrypoint
# Everything that must survive a redeploy lives on the volume mounted here:
# config.yaml, sign-in files (auths/), usage.sqlite3 and the session state.
ENV FUSEBOX_DATA=/data \
    FUSEBOX_CONFIG=/data/config.yaml \
    FUSEBOX_DEFAULT_HOST=0.0.0.0 \
    HOME=/data
WORKDIR /data
EXPOSE 8317
ENTRYPOINT ["/usr/local/bin/fusebox-entrypoint"]
