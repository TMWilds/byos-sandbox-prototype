# The n8n sandbox image, plus a listener for Lambda's image-build hooks.
# Lambda builds this from a zip on S3 (see build.sh). The FROM image must match
# the architecture in image.json (ARM_64 by default) and be publicly pullable.
FROM ghcr.io/n8n-io/n8n-sandbox-service-sandbox:1.18.0

COPY hooks.mjs start.sh /opt/byos/

# The daemon refuses everything but /healthz while it runs as root, so it must
# start as the image's own user.
USER 1000:1000
WORKDIR /home/user

EXPOSE 8081 8082
ENTRYPOINT ["/bin/sh", "/opt/byos/start.sh"]
