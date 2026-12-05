# Nextcloud image for the one-click stack: KaChat Nextcloud.
#
# The official image plus ffmpeg, which is what OC\Preview\Movie shells out to
# for video thumbnails. The panel (lib/nextcloud.js) switches the preview
# providers on with occ, since Nextcloud enables neither video nor HEIC by
# default.
#
# Built on stable, except while an update steps through the majors: the official image
# upgrades one major version at a time and will not start on data two behind it, so the
# panel sets NEXTCLOUD_TAG to the next major until it has caught up (apps.nextcloudBuildTag).
ARG NEXTCLOUD_TAG=stable
FROM nextcloud:${NEXTCLOUD_TAG}

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

LABEL org.opencontainers.image.title="kaspa-quick-start-nextcloud" \
      org.opencontainers.image.source="https://github.com/KaspaSilver/Kaspa-Quick-Start"
