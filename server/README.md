# Nyx Assistant SDK server

The Docker service forwards browser Agent Key request, poll, self and Nyx Responses calls to a fixed NyxID API origin. Each authenticated Responses request verifies its child credential with NyxID. An admitted model request can complete when its browser disconnects. The client recovers the stored answer by response ID.

Install relay dependencies with `npm ci --prefix server`. Run `node server/server.mjs` with `NYXID_ORIGIN`. The default upstream is `https://nyx-api.chrono-ai.fun`. The server listens on `PORT` (8080 by default), with `GET /healthz` for chrono-cd. The relay uses no service secret or database. Browser HTTP requests from any origin can use the supported methods and headers with `credentials: "omit"`. Each site stores its own encrypted child credential and links to the NyxID verification origin.

## Temporary OpenAI calls

Deploy this relay before the updated widget. The relay validates the child with `/api/v1/auth/agent-key/self` and binds the exact active user service slug, OpenAI catalog and `_nyxid_via` UUID. Live also checks proxy scope, credential presence and service status. It accepts only POST with JSON on `/api/v1/proxy/s/<slug>/live/sessions?_nyxid_via=<uuid>`. The SDK supplies a WebRTC offer, application instructions and local function definitions. The relay resolves models, limits delegation to Responses functions with sequential calls, and forwards the request to that exact NyxID route. The successful JSON response includes `session.id` and `transport.sdp`. Media flows between browser and provider over WebRTC. The relay never requests camera access.

| Environment | Default | Use |
|---|---|---|
| `OPENAI_LIVE_MODEL` | `gpt-live-1.2` | Version for new Live calls when the widget omits the model or chooses `latest`. Use a video-capable, wire-compatible Live version for upgrades. Explicit Live versions are preserved. |
| `OPENAI_LIVE_RESPONSES_MODEL` | `gpt-6-luna` | Responses model for delegated work. Choose an accessible model supporting functions and images. |

Set these on the relay and restart to change subsequent calls. Existing calls keep their models. The image-only deployment workflow preserves the running environment. Updating either environment value is a separate configuration change. The widget defaults to Live and omits the model ID for `latest`. Direct requests to NyxID bypass both relay defaults. Bot Voice and text requests keep their existing model selection.

The OpenAI service base in NyxID must already include `/v1`, as for Realtime. Check that the selected connection maps `live/sessions` to [OpenAI POST /v1/live/sessions](https://developers.openai.com/api/docs/guides/voice-webrtc.md) and permits both configured models. An older relay or unavailable upstream operation can return 404. A failed call is never retried automatically. Session creation may incur charges before WebRTC connects. [Delegation](https://developers.openai.com/api/docs/guides/live-delegation.md) can add token and sampled image charges.

For local validation, run `npm ci --prefix server --ignore-scripts` then `node --test test/server.test.mjs infra/chrono-cd/deploy.test.mjs`. These tests use loopback and simulated upstreams. They cannot confirm a deployed NyxID mapping, model access or media quality.

### Deprecated OpenAI Realtime path for temporary calls

Keep multipart `realtime/calls` and raw SDP answers available for older widgets and explicit Realtime pins. Live failures never trigger an automatic switch. Upgrading the relay alone leaves v0.3.1 on its default `gpt-realtime`. After deploying the Live relay, upgrade embedded and cached widgets, remove Realtime pins or select `latest`, then verify new calls reach `live/sessions` and receive `session.started`.

[OpenAI schedules shutdown](https://developers.openai.com/api/docs/deprecations/) of `gpt-realtime` and `gpt-realtime-2025-08-28` for 2027-01-20 and recommends `gpt-realtime-2.1` for continued Realtime use. This date applies only to those models. For a temporary rollback to an older relay, first verify model access and pin a supported Realtime model on the widget. This SDK path remains deprecated and offers no live video.

The SDK has no scheduled date for removing this route. Before removal, confirm all supported clients and rollback builds have migrated or reached end of support, verify Live audio, captions, tools, guided tours and hangup on migrated sites, and announce the breaking change. Keep compatibility while any dependency is unknown.

### Bot Voice

The relay also forwards Bot Voice discovery, options, sessions and controls. Browser WebSockets from any origin authenticate with a child credential in the first frame. The relay verifies the child and opens the exact NyxID session stream with its Authorization header. Configure the front proxy to forward WebSocket upgrades.

## Continuous deployment

The [SDK server workflow](../.github/workflows/server-image.yml) runs the relay and deployment tests before publishing the linux/amd64 image to GHCR. It deploys the digest returned by that build for server and deployment changes on either branch. You can also dispatch the workflow at either branch's current tip. The `sdk-server-*` tags publish images for manual use.

| Branch | GitHub environment | chrono-cd app in `nyx-assistant-sdk` | Public health check |
|---|---|---|---|
| `dev` | `staging` | `nyx-assistant-sdk-staging` | [Staging](https://nyx-assistant-sdk-staging-chronoai.apps.nyxid.ai/healthz) |
| `main` | `production` | `nyx-assistant-sdk` | [Production](https://nyx-assistant-sdk-chronoai.apps.nyxid.ai/healthz) |

Merge server changes into `dev` and verify the staging run. Promote to production by merging `dev` into `main`. The deploy job reads the live app, updates its image with an `If-Match` generation guard, then checks the applied revision, running Pod digest and public `/healthz`. The workflow summary records the verified revision and digest. [Metaverse deployment reference](https://github.com/ChronoAIProject/chrono-metaverse/blob/d1e0dd1132118f67dc422b5b3a85d7e3e83f53a2/.github/workflows/publish.yml)

The bootstrap specs retain `SDK_ORIGINS` for the older images they pin. The current relay accepts any origin out of the box, so rollout can use the existing image update. After applying a configuration change in chrono-cd, refresh the environment's key scope from the live app JSON with `node infra/chrono-cd/key-scope.mjs staging < live-app.json` (use `production` for `main`). [Production spec](../infra/chrono-cd/app.json) · [Staging spec](../infra/chrono-cd/app.staging.json)

Each GitHub environment stores a separate `CHRONO_CD_API_KEY` with NyxID `proxy` scope for chrono-cd. The scope file limits GET app, GET status, and PUT app to one organization, project and application. The PUT permits changing only the image. Supply the generated JSON to `nyxid api-key operations` using `--service chrono-cd --inputs` and an `--allow-endpoint` for each of its three operation IDs. Update the environment secret when rotating its key.
