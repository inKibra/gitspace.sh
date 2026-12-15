# Inference worker

Status: live (2026-10-29, `6214f49f`; platform `ce24c703`, `gitspace-inference-rebuild-20260913` deleted). Replaces the
platform-level inference Worker shipped in `e978eceb`. Checked live on PPVA (Bedrock): a prompt with an image answered
correctly.

## Goal

The workspace object never holds image bytes, in any form, and model requests never carry inline images. History
holds references (`gs-image:v1:<workspace>:<size>:<w>x<h>:<sha256>`). Every model request is serialized with references
and streamed out by an inference worker that writes each image in as the request leaves. The only image budget is the
model's own (count, bytes, dimensions); GitSpace adds no cap of its own.

## Shape

```mermaid
flowchart LR
  subgraph WS["Workspace object: references only"]
    A["pi-durable harness, history"] --> B["Account choice, pins, failover, request gate,<br/>fit images to the model by reference (size, w×h)"]
  end
  B -- "attempt: model, context with references,<br/>options, resolved credential" --> IW
  subgraph IW["Inference worker: loaded per workspace, ships in the tenant release"]
    C["pi-ai providers + Claude Code shaping<br/>(packages/inference-worker)"] --> F["fetch: stream the body out,<br/>references replaced by image data"]
  end
  F -- "read image by reference" --> R["ImageReader (stateless tenant entrypoint),<br/>props: { projectId, workspaceId }"]
  R --> S[("Account storage, account key")]
  C -- "assistant events and response headers, streamed" --> B
```

- **Where it runs:** the tenant's Worker Loader (`CODEMODE_LOADER`) loads it from modules in the tenant release, named
  `inference:<workspaceId>:<release>`. Each name is its own isolate, separate from the workspace object; a release gets
  fresh code. Nothing in the platform.
- **What stays in the workspace object:** pi-durable (agent loop, history, tools, compaction), the model catalog as
  data, account choice, credential pins, failover between accounts, the request gate, durable retries, and fitting
  images to the model's limits (references carry size and dimensions, so no bytes are needed).
- **What moves to the inference worker:** every chat request (`stream`, `streamSimple`), which builds and sends one
  request: pi-ai providers, Claude Code shaping and its billing attestation, and the vision fallback (a model request
  like any other). A profile's web search with a model (`webSearch`) runs there too: one non-streaming request with
  the provider's built-in search tool (`web-search.ts`), Claude Code's shape on a Claude subscription, ending in a
  `webSearch` event with the answer and results, or `webSearchError`.
- **What stays in the workspace object:** `generate_image` and `classify` (`generateImages`, `classify`). One call
  sends a prompt and at most a few images and gets one image or a short answer back, unlike a chat request carrying a
  whole context's images. `generate_image` loads stored input images (`images.load`) and stores its output as a
  reference. The profile's Images service (`images`) picks who draws: `cloudflare/<model>` runs a Text-to-Image model
  the worker's AI binding lists (`workers-ai-images.ts`), `<provider>/<model>` one of the profile's image models;
  unset, the profile's first image model, else `cloudflare/@cf/black-forest-labs/flux-2-klein-9b` when the binding
  lists it, else its first image model.
- **Services off:** `search`, `dictation` and `images` each take `off` (`SERVICE_OFF`). An admission names the tools
  its profile turns off (`withoutTools`: `web_search` for search, `generate_image` for images), and the harness
  configures the conversation without them, so the model is not offered them from its next turn; `web_fetch` stays.
  Dictation off, the composer shows no microphone and the dictation socket refuses a recording.
- **Decisions:** the profile's `decisions` service answers typed questions (bool, choice with criteria, score with
  criteria) about a state: history search's ranking (`historyJudgment`, in workspaces and ghosts), codemode's `judge`
  and the code-only `decide` tool (`runProfileDecision`). `cloudflare/<model>` runs a decision model the worker's AI
  binding offers (Clef and Jev on Workers AI, `cloudflare/@cf/cloudflare/clef-flash` the default; a Cell catalog's
  Text Classification rows): pi-ai's Workers AI System One transport with the worker's AI binding as its `fetch`
  (`workers-ai-decisions.ts`, loaded on the first decision). `<provider>/<model>`
  is a classifier model of the profile's own credentials, through pi-ai's `classify` (TypeSafe, OpenAI Decisions,
  OpenRouter and the other catalogs with classifiers). Off, or a model that fails or answers out of shape, the
  profile's `fast` chat model answers with structured output and the decision's `fallback` says why. Each decision
  adds its tokens and cost to the vault's `service_usage` as service `decision`, by the model that answered.

## The attempt boundary

One model request attempt is one RPC call, `run(attempt)`, on the loaded worker's `Inference` entrypoint
(`runtime-core/src/inference/attempts.ts` defines the attempt, its events and their wire codec).

- **In:** model, context (references only), stream options, the resolved credential for this attempt (the workspace
  object keeps account choice; the worker never stores credentials).
- **Out:** a `ReadableStream` of serialized pi assistant events plus the response status and headers the workspace
  reads for rate limits and usage (`attempt.observe`, `onResponse`). The workspace turns it back into pi's event stream.
- **Cancel:** an `AbortSignal` cannot cross RPC. The workspace cancels the returned stream; the worker aborts the
  provider request when its stream is cancelled.
- **Errors** come back as pi's error events, as a provider failure does today.

## Images

- **Reader:** `ImageReader`, a stateless entrypoint of the tenant script, handed to the loaded worker as
  `ctx.exports.ImageReader({ props: { projectId, workspaceId } })` in its `env`. It serves a reference that names that
  workspace, its project's base space or another workspace its project has (a conversation copied from another
  workspace keeps that workspace's references; one lookup of the project's definitions, made before any storage is
  read), from the account's own storage with the account key; any other reference is refused. The loaded worker cannot
  change `props`. An attempt leaves the workspace object with a note in place of each image whose workspace is no
  longer in the project (`omitLostImages`), so a deleted source does not fail the conversation's requests.
- **Streaming:** the provider serializes the request with references in place; the worker's `fetch` streams the body
  out, replacing each reference as it goes (`expandedRequest`). A Claude subscription request takes two passes: hash
  the expanded body (WASM XXH64), then send it with the attestation written in at its known length. Memory stays at a
  few chunks whatever the images add up to.
- **Every provider streams**, each through the path its pi-ai adapter allows (pi-ai 1.3.0):
  - Adapters that take our `fetch` and leave the base64 text alone (`anthropic-messages`, `openai-completions`,
    `openai-responses`, `azure-openai-responses`, `mistral-conversations`, `openrouter-images`,
    `pi-messages`) send through it.
  - **Google** (`google-generative-ai`, and `google-vertex`, which GitSpace does not admit) refuses a custom `fetch` and
    sends through Google's SDK with the global one, the image data passed through as text. The worker wraps the global
    `fetch`: a body carrying references goes out through the same streaming transport. (Before this, Google requests
    failed in GitSpace outright: the models layer always passed a `fetch`.)
  - **Bedrock** (`bedrock-converse-stream`) decodes image data to bytes for the AWS SDK. The attempt swaps each
    reference for a valid-base64 stand-in that names it (`restoreStandIns`); the SDK base64-encodes the bytes back
    unchanged into its JSON body and sends it through the global `fetch`, where the wrapper turns the stand-ins back
    into references and streams the images in. pi-ai's Bedrock code, auth and reply parsing are used as they are.
- **Cursor** was removed (2026-10-29): its own provider, sign-in, token refresh and usage. Its protobuf requests carried
  images inside content-addressed history blobs, which the streaming transport cannot reach, and nobody used it.

## Ingest

Built (2026-10-29). A client stores an image itself and hands the workspace its reference; the reference format is
`@gitspace/protocol-runtime/image-reference`, and a client may name a width and height of 0.

| Path | How it arrives |
| --- | --- |
| Images attached to a message (2026-11-13) | Uploaded to the drive like every attachment and named by an `<attachment … hash="sha256:…" />` tag (`@gitspace/protocol-runtime/chat-attachments`); before the turn's first request the workspace stores one rendition, resized to 2000 px and 4.5 MB by the Images binding, and each request adds its reference after the tag (`account-worker/src/chat-attachments.ts`) |
| Machine tool results (screenshots, image files read) | `MachineExecutor` stores each image of a result in the attached workspace's drive scope through the machine's blob store and returns references (`account-machine/src/machine-images.ts`) |
| Browser captures (cloud browser and your Chrome) | The browser session object already writes the capture to the workspace drive; the run's result names it by reference |
| Drive images read by `read` or `space_artifacts` | Named by reference without being read; an image in the project's drive or streamed before its digest was known is copied into the workspace's scope first |
| Codemode | A child's images reach the script as references; `images.read(image)` returns bytes through the workspace's `ImageReader`, passed to the sandbox as an argument so its `env` stays empty |

The workspace admits a reference only once it finds the bytes in its own scope with the stated size, and measures the
width and height from the first 256 KiB itself (`storedImages` in `runtime-images.ts`). It still stores an inline image
on arrival: from a machine or extension that has not updated, a cloud file read from Git, or `generate_image`'s output.
Your Chrome needed no extension change: its captures go through the browser session object.


## Probe results (2026-10-29)

From a Durable Object in a throwaway dispatch namespace, as the workspace object will call it:

- Worker Loader: wasm passed as the tenant's compiled module works; `ImageReader({ props })` in `env` works and sees
  its props (a plain loopback stub or an `RpcTarget` in `env` is refused); events stream back; cancelling the stream
  reaches the loaded worker; separate globals per name; object 70 MB + two loaded workers 70 MB each all succeeded;
  outbound fetch works; pi-ai with all 42 providers loads cold in 104 ms (our models layer bundle: 3.3 MB).
- Real requests (our `createVaultModels` in the loaded worker): Anthropic subscription with 2 images, "Red, blue" in
  1.8 s (images read in 436 ms); with 6.4 MB of images, correct in 2.4 s, attestation accepted; cancel mid-reply ends
  the stream; another workspace's reference is refused.
- Built module, live (2026-10-29), from a Durable Object loading the exact generated module with images read from
  R2 through a namespaced reader: Anthropic subscription with 2 images 200 "Red, Blue" in 3.9 s; Bedrock through the
  AWS SDK with stand-ins, 2 images 200 "Red, blue" in 2.7 s, and 6.4 MB of images 200 and correct in 5.3 s.
- Not run live: OpenAI, Google (no usable credential here).

## Test matrix before cutover

`packages/inference-worker/test/providers.test.ts` runs the built module in workerd with a fake reader and fake
upstreams, and checks the exact bytes each provider sends: Claude subscription (images written in, attestation over
the expanded body), OpenAI, Google, Bedrock through the AWS SDK; another workspace's
reference is refused before anything is sent. `runtime-core` tests the attempt codec, cancel and the stand-ins;
`account-worker` tests the real `ImageReader`.

## Order of work

1. **Platform ignores resource sources it does not know** (instead of refusing the release), so removing
   `inference-service` later cannot break restoring older releases.
2. **Inference worker**: the attempt boundary, the loaded worker with streaming expansion, `ImageReader`, Bedrock
   stand-ins, the global-`fetch` path for Google; Cursor removed.
3. **Cutover** in one release: the workspace uses the inference worker for every chat request; delete the platform
   `inference-service` source and `INFERENCE_SERVICE_NAME`, the deployed `gitspace-inference-rebuild-20260913` script
   (after the release), the image-bytes provider list (`BYTE_IMAGE_APIS`, `storedInline`) and `images.load` in the
   models layer.
4. **Ingest** paths (above), then delete the remaining workspace-side image handling. The inline caps stay only for
   inline images still in older histories.

Platform cleanup (separate, per `AGENTS.md`): remove the platform's default-frontend serving (accounts adopting a
default release copy its frontend into their own storage first), move native mirroring and machine-client resolution
into the account, move the Back to stable inference check into the tenant, and delete the old single-bundle deploy path.
