#!/bin/sh
# Builds the MicroVM image: zips this directory, uploads it to S3, and calls
# create-microvm-image. UNVERIFIED: never run against AWS.
#
# Needs: AWS credentials, AWS_REGION, BUCKET (same Region, Standard storage
# class), BUILD_ROLE_ARN (trusts lambda.amazonaws.com; s3:GetObject on the zip
# and CloudWatch Logs writes). Optional: KEY (default byos-sandbox/image.zip).
set -eu
: "${AWS_REGION:?}" "${BUCKET:?}" "${BUILD_ROLE_ARN:?}"
KEY="${KEY:-byos-sandbox/image.zip}"
export AWS_REGION BUCKET BUILD_ROLE_ARN KEY

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The Dockerfile must sit at the root of the zip.
(cd "$here" && zip -q "$work/image.zip" Dockerfile start.sh hooks.mjs)
aws s3 cp "$work/image.zip" "s3://$BUCKET/$KEY"

envsubst < "$here/image.template.json" > "$work/image.json"
aws lambda-microvms create-microvm-image --cli-input-json "file://$work/image.json" \
  --query imageArn --output text

echo "Wait for the build, then set SHIM_MICROVM_IMAGE_ARN to the ARN above:" >&2
echo "  aws lambda-microvms get-microvm-image --image-identifier <arn>" >&2
