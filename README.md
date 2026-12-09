# BYOS sandbox shim (prototype)

This is a throwaway prototype. It lets the n8n AI Assistant use sandboxes that
the n8n sandbox service does not run. n8n is unchanged: it talks to the shim as
if the shim were the sandbox service.

The question it answers: can a thin shim stand in for the sandbox service, with
AWS Lambda MicroVMs as the runtime behind it?

## How it works

The sandbox service has three parts: the Sandbox API, a Runner, and the
sandbox image. The image runs a daemon on port 8081 that serves exec and file
routes. Those routes are the public API routes without the `/sandboxes/{id}`
prefix. So the shim does three things:

1. It runs the sandbox lifecycle itself: `POST /sandboxes`, `GET /sandboxes/{id}`
   and `DELETE /sandboxes/{id}`, plus `GET /healthz`.
2. It forwards every other `/sandboxes/{id}/...` request to the daemon in that
   sandbox. It strips the prefix and streams the response, so exec output
   arrives as it happens.
3. It checks the `X-Api-Key` header.

```
n8n ──HTTP──▶ shim ──▶ Backend.create / status / delete    (Docker or Lambda MicroVM API)
                  └──▶ Backend.endpoint ──HTTP──▶ daemon :8081 in the sandbox
```

A `Backend` starts and stops sandboxes and says where each daemon is. The shim
keeps the map from the n8n sandbox id to the backend's own handle, because a
Lambda MicroVM cannot carry a caller-chosen id or tags.

| File | What it is |
| --- | --- |
| `src/server.ts` | API key check, lifecycle routes, streaming proxy |
| `src/store.ts` | The id map: in memory, saved to a JSON file |
| `src/backends/docker.ts` | A local container per sandbox, for the local proof |
| `src/backends/microvm.ts` | A Lambda MicroVM per sandbox. **Not run against AWS** |
| `test/conformance.ts` | Drives the shim with `@n8n/sandbox-client` through every call n8n makes |
| `test/microvm.test.ts` | Unit tests of the MicroVM backend with a fake AWS client |
| `microvm-image/` | The MicroVM image: Dockerfile, readiness hook, build script |
| `deploy/values-byos.yaml` | n8n Helm chart values that deploy the shim and point n8n at it |
| `Dockerfile` | The shim image |

## Behaviour

- **Ids.** A caller-supplied id must be a lowercase UUID, or the shim answers
  `400`. Without one, the shim generates one.
- **Create.** It answers `201` for a new sandbox and `200` for an existing id.
  It answers `409` when the existing sandbox has another `egress`. Creates for
  one id run one at a time, so two at once make one sandbox. A create returns
  only after the daemon answers `/healthz`.
- **Gone sandboxes.** A sandbox the backend no longer has gets `404 sandbox not
  found` on every route, and the shim drops it from its map. n8n then calls
  `getSandbox`, gets `404`, and creates a new sandbox under the same id. That is
  how the 8 hour MicroVM limit shows up to n8n.
- **Proxy.** Like the real runner, the daemon receives only `Content-Type` (and
  `Content-Length`) from the caller, never the API key. The backend adds its own
  headers, such as the MicroVM auth token.
- **Not supported.** `volumes` (answers `400`), tenants, admin routes, code
  sandboxes, idle stop and delete in the shim itself, `429` limits.
- **Responses.** `tenant_id` is always `__admin__`. `status` is `running` or
  `stopped`, as the backend reports it.

## Run the local proof

You need Node 24 or later and Docker. The sandbox image pulls anonymously.

```sh
npm install
npm run conformance     # starts a shim on the Docker backend and runs every check
npm test                # MicroVM backend unit tests
npm run typecheck
```

To run the shim on its own:

```sh
SHIM_API_KEY=dev npm start          # Docker backend on :8080
```

Then point a local n8n at it:

```sh
N8N_INSTANCE_AI_SANDBOX_ENABLED=true
N8N_INSTANCE_AI_SANDBOX_PROVIDER=n8n-sandbox
N8N_SANDBOX_SERVICE_URL=http://localhost:8080
N8N_SANDBOX_SERVICE_API_KEY=dev
```

The conformance script can also test a shim that is already running, such as
one with the MicroVM backend:

```sh
SHIM_URL=http://localhost:8080 SHIM_API_KEY=... npm run conformance
```

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SHIM_API_KEY` | required | The key n8n sends as `X-Api-Key` |
| `SHIM_BACKEND` | `docker` | `docker` or `microvm` |
| `SHIM_STORE_PATH` | none (memory only) | JSON file for the id map |
| `PORT` | `8080` | Listen port |
| `SHIM_READY_TIMEOUT_MS` | `120000` | How long a create waits for the daemon |
| `SHIM_DOCKER_IMAGE` | `ghcr.io/n8n-io/n8n-sandbox-service-sandbox:1.18.0` | Sandbox image |
| `SHIM_MICROVM_IMAGE_ARN` | required for `microvm` | Image ARN from `create-microvm-image` |
| `SHIM_MICROVM_IMAGE_VERSION` | latest | Image version |
| `SHIM_MICROVM_EXECUTION_ROLE_ARN` | none | Role the MicroVM runs with |
| `SHIM_MICROVM_NO_EGRESS_CONNECTOR_ARN` | none | Egress connector for `egress: "none"` |
| `SHIM_MICROVM_IDLE_SUSPEND_SECONDS` | `900` | Idle time before Lambda suspends a MicroVM |
| `SHIM_MICROVM_SUSPENDED_TERMINATE_SECONDS` | `3600` | Time suspended before Lambda terminates it |
| `SHIM_MICROVM_MAX_DURATION_SECONDS` | `28800` | Lifetime cap (Lambda's maximum) |

AWS Region and credentials come from the standard AWS SDK chain, such as
`AWS_REGION` and IRSA or EKS Pod Identity.

## The Lambda MicroVM backend

It uses `@aws-sdk/client-lambda-microvms` (3.1184.0). The service is
`lambda-microvms`, API version `2025-09-09`, signed as `lambda`. The MicroVM
operations are not in `@aws-sdk/client-lambda`.

| Shim call | Lambda call |
| --- | --- |
| create | `RunMicrovm`, with the image ARN, `maximumDurationInSeconds`, an idle policy with `autoResumeEnabled: true`, and a fresh `clientToken` |
| status | `GetMicrovm`. `PENDING` and `RUNNING` are running. `SUSPENDING` and `SUSPENDED` are stopped. `TERMINATING`, `TERMINATED` and `ResourceNotFoundException` are gone |
| delete | `TerminateMicrovm`. A missing MicroVM counts as done |
| endpoint | `https://<endpoint from GetMicrovm>`, with `X-aws-proxy-auth` from `CreateMicrovmAuthToken` (30 minutes, port 8081 only, renewed 5 minutes early) and `X-aws-proxy-port: 8081` |

Further choices:

- **Suspended MicroVMs.** The shim does not resume them. Lambda's auto-resume
  wakes a MicroVM on the next request to its endpoint.
- **Ephemeral sandboxes.** They get `suspendedDurationSeconds: 0`, so Lambda
  terminates them once they go idle.
- **Egress `none`.** It needs a VPC egress connector whose subnets have no route
  out. Without one, the shim refuses the create. The docs do not describe a
  "no internet" option. This approach is an inference.

### The image

`microvm-image/Dockerfile` builds on the n8n sandbox image. It adds
`hooks.mjs`, which answers Lambda's lifecycle hooks on port 8082. The image
build calls `POST /aws/lambda-microvms/runtime/v1/ready`. The hook answers
`200` once the daemon serves `GET /stat?path=/home/user`, and `503` until then.

The hook checks a real route on purpose. The daemon refuses every route except
`/healthz` while it runs as root. The docs do not say which user a MicroVM runs
its process as. If Lambda ignores `USER 1000`, the build fails at `/ready`
instead of producing a broken image. Locally, the hook answered `200` as uid
1000 and `503` as root.

## AWS runbook (for someone with credentials)

None of this has been run. Expect to fix things.

1. **Pick a Region** where Lambda MicroVMs are available, such as `us-east-1`.
   Set `AWS_REGION`.

2. **Create a build role.** It must trust `lambda.amazonaws.com` and allow:
   - `s3:GetObject` on the image zip
   - `logs:CreateLogGroup`, `logs:CreateLogStream` and `logs:PutLogEvents`

3. **Build the image.** Use an S3 bucket in the same Region, in the Standard
   storage class. The script needs `zip`, `envsubst` and the AWS CLI with
   `lambda-microvms`. It is in AWS CLI 2.36 or later.

   ```sh
   AWS_REGION=us-east-1 BUCKET=my-bucket \
   BUILD_ROLE_ARN=arn:aws:iam::<account>:role/<build-role> \
   microvm-image/build.sh
   aws lambda-microvms get-microvm-image --image-identifier <image-arn>
   ```

   Wait until the image is ready. Check that the build logs show the `ready`
   hook answering `{"hook":"ready","ok":true}`.

4. **Create the shim's IAM role** for its Kubernetes ServiceAccount, through
   IRSA or Pod Identity. Use this policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "RunFromImage",
         "Effect": "Allow",
         "Action": "lambda:RunMicrovm",
         "Resource": "arn:aws:lambda:<region>:<account>:microvm-image:n8n-byos-sandbox"
       },
       {
         "Sid": "ManageMicrovms",
         "Effect": "Allow",
         "Action": [
           "lambda:GetMicrovm",
           "lambda:TerminateMicrovm",
           "lambda:CreateMicrovmAuthToken"
         ],
         "Resource": "*"
       },
       {
         "Sid": "PassConnectors",
         "Effect": "Allow",
         "Action": "lambda:PassNetworkConnector",
         "Resource": "*"
       }
     ]
   }
   ```

   No MicroVM ARN format is documented, so the second statement uses `*`. AWS's
   own example scopes these actions to the image ARN. Try that first. If you set
   `SHIM_MICROVM_EXECUTION_ROLE_ARN`, also allow `iam:PassRole` on that role.

   `RunMicrovm` attaches the default `INTERNET_EGRESS` and `HTTP_INGRESS`
   connectors, and that needs `lambda:PassNetworkConnector`. The AWS docs do
   not list this permission. A statement scoped to the connector ARNs was still
   denied, so it uses `*`. Allow about 90 seconds for the policy to take effect.

5. **Build and push the shim image** to a registry the cluster can pull from.

   ```sh
   docker build -t <registry>/byos-sandbox-shim:0.1.0 .
   ```

6. **Create the shared key** in n8n's namespace:

   ```sh
   kubectl create secret generic byos-sandbox-shim --from-literal=api-key="$(openssl rand -hex 32)"
   ```

7. **Deploy.** Edit `deploy/values-byos.yaml`:
   - the shim image
   - the IAM role annotation
   - `AWS_REGION`
   - `SHIM_MICROVM_IMAGE_ARN`

   Then install it with your usual values:

   ```sh
   helm upgrade --install n8n <n8n-hosting>/charts/n8n -f my-values.yaml -f deploy/values-byos.yaml
   ```

8. **Test.**
   1. Run the conformance script against the shim:

      ```sh
      kubectl port-forward svc/byos-sandbox-shim 8080:8080
      SHIM_URL=http://localhost:8080 SHIM_API_KEY=<key> npm run conformance
      ```

      The last two checks run only with the in-process Docker shim.
   2. In n8n, ask the AI Assistant to build a workflow. Watch the shim's logs
      for `created`.
   3. Check what happens after the MicroVM is suspended: wait past the idle
      window, then use the thread again.
   4. Check what happens after it is terminated: run
      `aws lambda-microvms terminate-microvm`, then use the thread again. n8n
      should recreate the sandbox.

## Helm chart findings

`deploy/values-byos.yaml` renders with the chart on the current branch.
`helm template` and `helm lint` both pass. The env lands in the shared
ConfigMap. `N8N_SANDBOX_SERVICE_API_KEY` lands as a `secretKeyRef` in the main
and worker containers. The config checksum changes, so n8n pods roll. These
points were awkward:

1. **Env values are not templated.** `N8N_SANDBOX_SERVICE_URL` cannot be written
   as `{{ include "n8n.fullname" . }}-...`. As a result, the shim's objects use
   a fixed name, `byos-sandbox-shim`, rather than one derived from the release.
   Two releases in one namespace would clash.
2. **extraObjects get the chart's `app.kubernetes.io/name: n8n` label.** The
   shim's Deployment, Service and ServiceAccount were labelled as n8n until each
   set its own name label. The object's label wins, but you have to know to set
   it.
3. **The chart's NetworkPolicy selects pods by name and instance only.** Pod
   template labels copied from the chart would put the shim under n8n's
   NetworkPolicy. That policy allows ingress only on `service.port`, so n8n
   could not reach the shim on 8080. The values use separate pod labels.
4. **Egress.** If `networkPolicy.egress` is set, it replaces the chart's
   allow-all egress rule. It then needs a rule to the shim.
5. **No first-class place for a sidecar service.** About 100 lines of raw
   Deployment, Service and ServiceAccount YAML go through `extraObjects`. Nothing
   is inherited: image pull secrets, common labels on pods, security defaults or
   resources. A `sandbox:` block in the chart, or a small chart of its own, would
   be easier to support.
6. **Env placement.** The Instance AI module loads on main, worker and
   webhook-processor pods, so the settings go in `env.shared`. This hands the
   sandbox API key to workers too. It is not clear whether workers use it.

## Differences from `docs/API.md`, and other findings

- The shim needed no workaround for the API itself. The daemon routes are
  exactly the API routes without the prefix, and the SDK accepted the shim's
  responses as they are.
- **Exec output.** The daemon adds a newline to output that does not end in
  one. `printf abc` returns `"abc\n"`. API.md does not mention this.
- **listFiles.** The `extension` filter keeps directories. With
  `extension=.json` the result was `deep, three.json`. API.md does not say so.
- **writeFile.** With `overwrite=false` on an existing file, the daemon answers
  `409`.
- **Exec timeout.** A timed-out exec reports `exitCode: -1`, `timedOut: true`
  and `killed: true`.
- **Request bodies.** The shim must not take `req.destroyed` as a sign that the
  client has gone. Node sets it once the request body has been read. An early
  version did this, and so turned a `404` for an out-of-band deleted sandbox
  into a dropped connection.

## Verified and not verified

| Item | Status |
| --- | --- |
| Shim with Docker backend, every n8n SDK call (33 checks) | Verified locally, all pass |
| Exec streaming, non-zero exit, timeout, abort (process killed) | Verified locally |
| `writeFiles` tar, 5 MiB binary round trip, 2 MiB exec output | Verified locally |
| `npm install` and running a Node script in `/home/user/workspace` | Verified locally |
| Create, reconnect (`200`), egress `409`, concurrent create, delete then `404`, recreate under the same id | Verified locally |
| Shim container image builds and starts | Verified locally |
| MicroVM image builds; ready hook passes as uid 1000 and fails as root | Verified on Lambda in `eu-west-1` on 4 December 2026. The build took about two minutes |
| MicroVM backend logic (state mapping, token cache, idle policy, egress) | Unit tests with a fake client only |
| Shim with MicroVM backend, run locally against real MicroVMs (31 checks; the two Docker-only checks do not run) | Verified on Lambda, all pass. A create takes about 1.5 s |
| Daemon called directly through the MicroVM endpoint: `stat`, streamed exec, npm registry reachable | Verified on Lambda |
| The shim's IAM policy from the runbook | **Not verified**. The run used a developer's own credentials |
| Streaming exec through the MicroVM HTTPS endpoint for minutes | **Not verified**. Streams of a few seconds work unbuffered. Proxy timeouts and body limits are not documented |
| Whether Lambda honours `USER 1000` | Verified on Lambda: `id` in the sandbox reports uid 1000 |
| What `GetMicrovm` returns long after termination | **Not verified**. Not documented. Both outcomes are handled |
| Auto-resume of a suspended MicroVM on a proxied request | **Not verified** |
| Egress `none` through a VPC connector | **Not verified**. An inference from the docs |
| Helm values | `helm template` and `helm lint` only. Not installed on a cluster |
| A real n8n instance using the shim | **Not verified** |

## Known gaps

- **One replica only.** The id map lives in one process. If the map is lost,
  MicroVMs are left running until their idle policy ends them. A real version
  needs a shared store, such as DynamoDB.
- **Gateway errors pass through to n8n.** A `403` from an expired token reaches
  n8n unchanged, and so does a `502` from a failed auto-resume. Neither is
  retried.
- **Docker backend and `egress: "none"`.** The backend refuses these creates. A
  published port needs a network.
- **Token mint rate.** `CreateMicrovmAuthToken` is limited to 50 requests per
  second. The cache keeps the shim well under that.
