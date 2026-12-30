---
title: Image, video and speech services
slug: /provide/media
description: Sell image generation and editing, video generation and text-to-speech with per-image, per-video, per-second or per-character pricing instead of token pricing.
---

# Image, video and speech services

Text services charge per token. Image, video and speech services charge per unit instead: per generated image, per delivered video, per second of video, or per character read aloud. You set this with `unitBillingModels` on the service, or the `--unit-billing-models` option of `antseed config seller add-service`.

Three built-in plugins support unit billing:

| Plugin | Protocol key | Units |
|---|---|---|
| `openai` | `openai-images` | `output_images` |
| `openai` | `openai-audio-speech` | `input_characters` |
| `venice-video` | `venice-video` | `video_generations`, `video_seconds` |
| `fal-video` | `fal-video` | `video_generations`, `video_seconds` |

If you configure unit billing on a provider whose plugin doesn't support it, `antseed seller start` warns that the setting is ignored.

## Unit billing models

A unit billing model maps a protocol key to a list of priced components:

```json
{
  "openai-images": {
    "version": 1,
    "components": [
      { "unit": "output_images", "priceUsd": 0.003 }
    ]
  }
}
```

A component can carry a `match` object to price tiers. Match keys are `model`, `size`, `quality`, `resolution`, for video `aspect_ratio`, `audio` and `reference_video` (`"true"` or `"false"`), and for image edits `input_images` (the number of image files sent, such as `"1"`), compared with the request's values. Components that match add up. A model holds up to 64 components (8 for buyers on metadata before v16; services using `aspect_ratio`, `audio` or more than 8 components need v16, `reference_video` needs v17 and `input_images` needs v18). Every billed unit must match a component: a request that matches none is refused, not served for free.

An image must have the size the request asked for. When a request sends a `size` such as `1536x1024` and every image your upstream returns has another size, your seller answers with an `image_size_mismatch` error and charges nothing. The buyer proxy then tries another seller, unless the request is pinned to yours. The match is exact, to the pixel, and buyers check it too. The exceptions:

- A stream that has already started can't become an error. The buyer keeps what arrived and pays nothing for it.
- When only some images have another size, the answer is delivered. Those images are not charged, but the tokens your upstream reports for the answer are.
- A linked image (`url`), and one that isn't a readable PNG, JPEG, WebP or GIF, is delivered and charged as before.
- Sizes such as `auto` accept any image.

Send `b64_json` as standard base64, with `+` and `/`. For a request with such a `size`, an image in the URL-safe alphabet (`-` and `_`), or with any other character before its size can be read, counts as one of the wrong size: programs decode such text differently, so they could see different images.

Image, video and speech services are not health-probed, because a probe would generate a paid result. The Venice and fal video plugins instead check for free on each health sweep: Venice reads the key's balance and its public model list, and fal reads its model list, plus the balance when `FAL_VIDEO_API_KEY` has fal's `billing:usage:read` permission. Without that permission the fal seller logs at startup that its balance check is off, and keeps selling. A model that fails these checks is announced as failing, so buyers skip it, and as healthy again once they pass.

## Routing services

A routing service ranks other sellers for a buyer request; it does not serve inference. Routing is a service category, not one API: each routing API is its own service API protocol with its own provider plugin, and none is a default. Today's routing protocol is `irp-suggest` ([Inference Routing Protocol](https://github.com/inference-routing/spec) suggest-only mode). Bill one `completed_requests` unit per well-formed ranking. IRP paths name no service, so a seller can offer only one `irp-suggest` service.

```json title="provider service settings"
{
  "services": ["alpha-route"],
  "serviceApiProtocols": { "alpha-route": ["irp-suggest"] },
  "serviceUnitBillingModels": {
    "alpha-route": {
      "irp-suggest": { "version": 1, "components": [{ "unit": "completed_requests", "priceUsd": 0.001 }] }
    }
  }
}
```

The ranking price is separate from the token price of the seller that serves the inference. Errors and malformed rankings are not billed. Older buyers reject announcements containing `completed_requests`, so run routing services on separate peers until buyers upgrade. See [Model Routing](/docs/model-routing).

Routing plugins:

- `irp-router` serves any IRP router you run or use, forwarding both IRP endpoints to its URL:

```bash
antseed config seller add-provider router --plugin irp-router --base-url https://router.example.com
antseed config seller add-service router my-router --input 0 --output 0
```

- `free-model-router` answers the IRP endpoints itself, lists `*` so buyers send candidates from their own catalog, ranks the free ones by their live Artificial Analysis score, and is free by default:

```bash
antseed config seller add-provider router --plugin free-model-router
antseed config seller add-service router free-model-router --input 0 --output 0
```

Free rankings count toward `seller.freeTier` like any other free service.

## Image services

The `openai` plugin serves the OpenAI Images API (`/v1/images/generations`, and `/v1/images/edits` when the service accepts image input). It advertises a service as an image service when the upstream model ID belongs to a known image model family, such as `qwen-image`, `flux-2-…`, `seedream-v4…`, `hunyuan-image-…`, `z-image-…` or `gpt-image-…`. Image services behind OpenRouter are not advertised.

```bash
antseed config seller add-provider images --plugin openai \
  --base-url https://api.example-inference.com

antseed config seller add-service images qwen-image \
  --input 0 --output 0 \
  --categories creative \
  --capabilities '{"inputs":["text"],"outputs":["image"],"supportedParameters":["size","output_format","seed"]}' \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.003}]}}'
```

Image services announce `outputs: ["image"]` automatically. Buyers route a multipart `/v1/images/edits` request automatically only to services that list `image` in `supportedParameters`; a request pinned to one seller goes there regardless. Set `inputs` to match:

- Generation only: `inputs: ["text"]`, no `image` parameter.
- Generation and edits: `inputs: ["text","image"]` and `image` in `supportedParameters`.

Announce edits only when this exact upstream model and plugin handle edit requests end to end, not merely because the upstream platform offers editing somewhere.

To price by size or quality, add one component per tier:

```json
{
  "openai-images": {
    "version": 1,
    "components": [
      { "unit": "output_images", "priceUsd": 0.003, "match": { "size": "1024x1024" } },
      { "unit": "output_images", "priceUsd": 0.006, "match": { "size": "1536x1024" } }
    ]
  }
}
```

### Venice image edits

Venice has no OpenAI `/v1/images/edits`. Its edits run on separate edit models (`GET https://api.venice.ai/api/v1/models?type=inpaint`), so the `openai` plugin pairs a generation service with its edit model. Buyers call one service id for both: `/v1/images/generations` uses the generation model, `/v1/images/edits` the paired edit model.

```bash
antseed config seller add-service venice qwen-image-3-pro \
  --venice-edit-model qwen-image-3-pro-edit \
  --input 0 --output 0 \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.05}]}}'
```

This stores `"imageEditModel": "qwen-image-3-pro-edit"` under the service in `config.json`. The pairing is only accepted when the provider's base URL is Venice. A paired service announces `inputs: ["text","image"]` and adds `image` and `moderation` to its `supportedParameters`; an unpaired one announces `inputs: ["text"]` and answers edits with `400`.

The seller translates each edit:

| Buyer sends | Venice receives |
|---|---|
| One `image` file | `POST /api/v1/image/edit` |
| Several images (`image[]` parts, as the OpenAI SDK sends a list), or a `quality` field | `POST /api/v1/image/multi-edit`, first image as the base |
| `moderation: "low"` / `"auto"` | `safe_mode: false` / `true` |
| `aspect_ratio`, `resolution`, `output_format`, `quality`, `safe_mode`, `enhance_prompt`, `disable_prompt_optimization_thinking` | Passed through |

Venice answers with the image file; the seller returns it as an OpenAI images response, `{"created": …, "data": [{"b64_json": "…"}]}`, so the edit is billed as one `output_images` like a generation. Venice errors keep their status and are not billed. `mask`, `n` other than `1`, `response_format=url` and any other field are refused with `400` before calling Venice. How many images a model takes is up to Venice (`maxInputImages` in its model list, usually up to 6).

Generation and edits share the service's `openai-images` price, and seller startup warns when a paired service has none. Venice can charge more for an edit than for a generation (for some models, also per extra input image or for `2K`/`4K` output), so set the price to cover the dearer case.

### Runware image models

The `runware-image` plugin sells Runware's image models through the OpenAI Images API. Name each service without `@` (buyers read `peer@service`), set `--upstream` to the Runware model ID (its AIR), and give every service `openai-images` pricing:

```bash
export RUNWARE_IMAGE_API_KEY='replace-with-your-runware-key'
antseed config seller add-provider runware-images --plugin runware-image

antseed config seller add-service runware-images qwen-image \
  --upstream 'runware:108@1' \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.006}]}}'
```

At startup the seller reads each model's request schema from Runware's docs and announces the fields it takes, and edits when the model takes input images. It maps `size`, `quality`, `resolution`, `n`, `background`, `output_format` and `response_format` to Runware's fields and refuses a priced option the model does not take, so the image made is the one billed. Runware's prices depend on the model (by pixels, by quality and size, or by resolution tier), so price each billed option at its dearest. Each health sweep reads the model's status and the Runware balance, both free calls. The [plugin README](https://github.com/Antseed/antseed/tree/main/plugins/provider-runware-image) lists every field.

### Edit input images

Some upstreams bill each image an edit sends as input, on top of the output (some fal edit endpoints charge per input image, more for larger ones). An edit is priced with `input_images`, the number of image files it sends (`image`, `image[]` and `mask` parts, counted the same way by buyer and seller), and a generation has none. Components add up, so add one component per count you accept, worth that many input images at the upstream's dearest input price:

```json
{
  "openai-images": {
    "version": 1,
    "components": [
      { "unit": "output_images", "priceUsd": 0.05 },
      { "unit": "output_images", "priceUsd": 0.012, "match": { "input_images": "1" } },
      { "unit": "output_images", "priceUsd": 0.024, "match": { "input_images": "2" } }
    ]
  }
}
```

An edit with a count no component names (three images here) is refused with `400 invalid_billing_request` before payment and without calling the upstream. A service with no `input_images` component bills edits like generations. The components are per output image, so with `n` above 1 the input is charged once per image. Services that price `input_images` need metadata v18; buyers on older releases don't see them.

## Speech services

The `openai` plugin serves the OpenAI speech API, `POST /v1/audio/speech` (JSON in, an audio file out), as the `openai-audio-speech` protocol. It advertises a service as a speech service when the upstream model ID is a text-to-speech model: OpenAI's `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts`, and Venice's `tts-…` models (`GET https://api.venice.ai/api/v1/models?type=tts`). Speech services announce `inputs: ["text"]` and `outputs: ["audio"]`.

Price speech per character of the `input` text with `input_characters`; `priceUsd` is the price of one character. Venice lists its prices per million characters, so divide by 1,000,000:

```bash
# Kokoro, an open-weight model, at $3.50 per million characters
antseed config seller add-service venice tts-kokoro \
  --unit-billing-models '{"openai-audio-speech":{"version":1,"components":[{"unit":"input_characters","priceUsd":0.0000035}]}}'
```

- A request is charged only when audio comes back (a `2xx` answer that is not JSON). A refused voice or any other error is free, even when the upstream labels its JSON error as audio.
- Characters are counted as Unicode code points of `input`, the same way on the buyer and the seller. Prices travel in peer metadata as 32-bit floats, about seven significant digits, which is far below a cent per request.
- The price is known before the request is sent (characters × `priceUsd`), and the buyer refuses a charge for more characters than it sent.

### Voices

Each speech service announces its voices under `capabilities.speech`:

| Field | Values |
|---|---|
| `voices` | Every voice name the service accepts, up to 128 |
| `customVoices` | `true` when the upstream also takes account-specific voice IDs that are not listed |
| `formats` | `response_format` values it can return, for example `["mp3","wav"]` |

A Venice speech service reads all three from Venice's model list at startup, unless you set `capabilities.speech.voices` yourself. Buyers see them in `GET /v1/models?type=speech`. When a service lists its voices and does not take custom voice IDs, the seller refuses any other voice with `400 unsupported_voice` and the list of voices, before calling the upstream or charging: a buyer never gets a different voice than the one it asked for. A request without `voice` gets the upstream's default voice where it has one; OpenAI requires a voice.

Speech services need metadata v15. Sellers leave them out of the metadata they serve to buyers that predate it, so those buyers keep seeing the seller's other services.

## Video services

### Your own video model

Implement the [Venice video API](https://docs.venice.ai/api-reference/endpoint/video/queue) on your server, then point the `venice-video` plugin at it:

| Endpoint | Returns |
|---|---|
| `POST /api/v1/video/queue` | JSON with a `queue_id` |
| `POST /api/v1/video/retrieve` | JSON status while the job runs; `video/mp4` when it is finished |

```bash
export VENICE_VIDEO_API_KEY=<your-api-key>
antseed config seller add-provider video --plugin venice-video \
  --base-url https://video.example.com

antseed config seller add-service video <video-model> \
  --capabilities '{"video":{"durationsSeconds":[5,10],"resolutions":["720p"]}}' \
  --unit-billing-models '{"venice-video":{"version":1,"components":[{"unit":"video_generations","priceUsd":0.5}]}}'
```

The service ID is sent unchanged as `model` to your API, so don't set `--upstream`. A `status` of `FAILED`, `ERROR` or `CANCELLED` ends the job unpaid.

At startup the plugin also reads `GET /api/v1/models?type=video` and announces the queue fields each model takes as `supportedParameters`, so buyers send only those. If your server has no model list, set `supportedParameters` in `--capabilities` yourself, for example `["duration","image_url","prompt","resolution"]`.

### Audio input (lip sync)

Some video models take an audio file and animate a character to it, for example a narration a face should speak (on Venice: models whose `model_spec.constraints.audio_input` is `true`, such as `seedance-2-5-reference-to-video-basic`, `wan-2.6-image-to-video` and `minimax-h3-reference-to-video`). Buyers send it as `audio_url`: a data URL or a public `https` URL, WAV or MP3, at most 30 s and 15 MB on Venice.

Announce `audio` in `capabilities.video.inputs`. The `venice-video` plugin then announces `audio_url` in `supportedParameters`, and buyers that send `audio_url` are routed only to services that announce it. When you set no `inputs`, the plugin follows Venice's `audio_input`. The audio is passed to the upstream unchanged and billed as part of the video, by the same `video_generations` or `video_seconds` price.

```bash
antseed config seller add-service video seedance-2-5-reference-to-video-basic \
  --capabilities '{"video":{"durationsSeconds":[5,10,15],"resolutions":["720p","480p"],"aspectRatios":["16:9","9:16","1:1"],"inputs":["first_frame","reference_image","audio"],"audio":true}}' \
  --unit-billing-models '{"venice-video":{"version":1,"components":[
    {"unit":"video_seconds","priceUsd":0.3,"match":{"resolution":"720p"}},
    {"unit":"video_seconds","priceUsd":0.13,"match":{"resolution":"480p"}}]}}'
```

Don't confuse it with `audio`, a `true`/`false` request field that turns on generated sound for models that make their own.

### Prices by aspect ratio and audio

Some upstreams charge differently for the same resolution and length depending on the aspect ratio or on generated sound (on Venice, Seedance at 480p for 4 s costs $0.51 at 16:9 and $0.67 at 21:9, and Veo costs less without audio). Match `aspect_ratio` and `audio` next to `resolution` to charge each its own price:

```json
{"venice-video":{"version":1,"components":[
  {"unit":"video_seconds","priceUsd":0.0701,"match":{"resolution":"480p","aspect_ratio":"16:9","audio":"true"}},
  {"unit":"video_seconds","priceUsd":0.0921,"match":{"resolution":"480p","aspect_ratio":"21:9","audio":"true"}}]}}
```

A create that leaves out `aspect_ratio` is priced at the first entry of `capabilities.video.aspectRatios`, and one that leaves out `audio` at `capabilities.video.audio`. The `venice-video` plugin sends Venice those same values, and refuses an aspect ratio you don't list (`422 unsupported_video_option`, before payment), so every create it serves has a price. On `fal-video` nothing is filled in: a create is priced by the options it names, so one that leaves out an option your components require is refused. A request no component matches is refused, not served for free.

### Reference videos

Reference-to-video models (Seedance 2.5 R2V on Venice and fal) take reference images, audio and videos. Upstreams don't charge for reference images or audio, but they do bill reference videos by their length, on top of the output: on Venice a 10 s 720p Seedance clip quotes $2.89 alone and $4.32 with 15 s of reference video, and fal bills the input video's seconds with the output's. A create that sends reference videos (`reference_video_urls`, or fal's `video_urls`) is priced with `reference_video: "true"`, and any other create with `"false"`. Price that as a flat charge per video for the most reference video the upstream takes (30 s in total for Seedance 2.5 on both Venice and fal), at the shortest clip, where it adds the most: on Venice, 30 s of reference video adds $4.72 to a 4 s 720p clip but $1.70 to a 30 s one. Add a $0 charge that prices creates without reference videos, because every create counts one video generation and must match a component. At Venice's cost for 720p 16:9:

```json
{"venice-video":{"version":1,"components":[
  {"unit":"video_seconds","priceUsd":0.29,"match":{"resolution":"720p"}},
  {"unit":"video_generations","priceUsd":0},
  {"unit":"video_generations","priceUsd":4.72,"match":{"resolution":"720p","reference_video":"true"}}]}}
```

The `venice-video` and `fal-video` plugins refuse a create that sends reference videos when no `reference_video: "true"` component matches it, for example a 480p create when only 720p has one (`400 unsupported_video_input`, before payment), so they are never served below cost. That covers every clip from 4 s ($1.16 + $4.72 = $5.88, Venice's quote) to 30 s ($8.70 + $4.72 against $10.37). Services that price `reference_video` need metadata v17; buyers on older releases don't see them. A buyer refuses a video above its `payments.maxVideoRequestUsdc` ($5 by default), so a reference-video charge priced for 30 s may need buyers to raise it.

### fal.ai models

The `fal-video` plugin relays fal's queue API. The service ID is the fal endpoint ID (at most 64 characters), or a name of your own with `upstreamModel` set to the endpoint ID, and every service needs `fal-video` pricing:

```bash
export FAL_VIDEO_API_KEY=<your-fal-key>
antseed config seller add-provider fal --plugin fal-video

antseed config seller add-service fal <fal-endpoint-id> \
  --unit-billing-models '{"fal-video":{"version":1,"components":[{"unit":"video_seconds","priceUsd":0.1}]}}'
```

Requests are passed to fal unchanged, except that `duration` is removed for video edit and talking-avatar endpoints that take none. At startup the seller announces each endpoint's input field names from fal's schema as `supportedParameters`, so buyers can use the model's own field names (for example `start_image_url` for Kling V3).

### Alibaba Cloud Model Studio models

The `alibaba-video` plugin relays Model Studio's video models, such as Wan 3.0 and HappyHorse. It serves the `fal-video` protocol, so buyers use it like any fal service, and every service needs `fal-video` pricing:

```bash
export ALIBABA_VIDEO_API_KEY=<your-model-studio-key>
antseed config seller add-provider alibaba-video --plugin alibaba-video

antseed config seller add-service alibaba-video wan3.0-video \
  --unit-billing-models '{"fal-video":{"version":1,"components":[
    {"unit":"video_seconds","priceUsd":0.06,"match":{"resolution":"480p"}},
    {"unit":"video_seconds","priceUsd":0.12,"match":{"resolution":"720p"}},
    {"unit":"video_seconds","priceUsd":0.24,"match":{"resolution":"1080p"}}]}}'
```

API keys belong to one region. The plugin uses the Singapore endpoint unless you set `baseUrl`. Buyers must send `duration`, and video and audio inputs are refused before payment, because Model Studio bills an input video on top of the output. The plugin translates text, first and last frames, and reference images. Each health sweep checks the key only: Model Studio has no free per-model check for video or a balance API, so an account out of credit shows up as a rejected create.

### Runware models

The `runware-video` plugin relays Runware's Seedance 2.0, Seedance 2.0 Fast, Seedance 2.5 and Kling 3.0 models. It serves the `fal-video` protocol and takes fal's request fields for the same models, so buyers use it like any fal service, and every service needs `fal-video` pricing. Set `--upstream` to the Runware model (its AIR):

```bash
export RUNWARE_VIDEO_API_KEY='replace-with-your-runware-key'
antseed config seller add-provider runware --plugin runware-video

antseed config seller add-service runware bytedance/seedance-2.5/text-to-video \
  --upstream 'bytedance:seedance@2.5' \
  --unit-billing-models '{"fal-video":{"version":1,"components":[
    {"unit":"video_seconds","priceUsd":0.13,"match":{"resolution":"480p"}},
    {"unit":"video_seconds","priceUsd":0.27,"match":{"resolution":"720p"}}]}}'
```

**What buyers can send.** For Seedance the plugin translates resolutions up to 4K, aspect ratios, first and last frames, reference images, videos and audio, editing and extending a video (Seedance 2.5 only), draft previews and audio; for Kling, frames, elements, multi-shot prompts, the intelligent shot type and sound. A few fal fields with no Runware equivalent, such as Kling's `cfg_scale`, are not sent. Media can be public https URLs or inline: inline media goes inside the Runware task, so the plugin uploads nothing separately (what Runware keeps of a task's inputs is up to its retention policy). Buyers must send `duration`, and `resolution` spelled as priced (`720p`, `4k`) when the service is priced by resolution; an edit's source must be an inline MP4 as long as `duration`, and only MP4 output is offered, since only an MP4 counts as delivered.

**Pricing.** Reference videos, edits and extensions are billed by Runware on the input's seconds too, so price them with a flat `video_generations` component matched on `"reference_video": "true"` for Runware's cap on reference video, in total (30 seconds on Seedance 2.5, 15.2 on Seedance 2.0 and 2.0 Fast), together with an unconditional `{"unit":"video_generations","priceUsd":0}` component (once any component prices `video_generations`, every create carries one, and a create without a reference video needs a price for it too). Kling costs more with sound, which is on unless the create turns it off, so price Kling at the with-sound rate. The [plugin README](https://github.com/Antseed/antseed/tree/main/plugins/provider-runware-video) lists every field and the pricing rules.

**Jobs and health.** From 60 minutes after a job was accepted, no new retrieve is admitted: the job is reported failed, which releases its payment channel. A retrieve admitted before then may still finish polling and start or finish its download, and the job stays open until it is done. The plugin keeps almost no state: only the jobs it reported failed, in the seller's data directory. Finished videos are fetched only from Runware's own hosts. Each health sweep reads the Runware balance, a free call, and stops advertising the services when it falls to `RUNWARE_VIDEO_MIN_BALANCE_USD` (default 0).

### Video edit models

Video-to-video models take a buyer's source video (`video_url`) and change part of it: a new character from an image (MiniMax H3 Max Recast, Kling V3 motion control), or a text instruction (Kling v4 edit, Wan 2.7 edit). Add them like any other video service; the plugin does the rest at startup:

- It reads the model's inputs (fal's schema, or Venice's model list) and announces `video` in `capabilities.video.inputs` and `video_url` in `supportedParameters`, so buyers route edits only to you when you take them. It also announces the required inputs and resolutions, and, on fal, the whole-second durations from fal's source limits.
- It checks only the source's length: `duration` must be the inline source's length in whole seconds, rounded down, or the create is answered `422 invalid_video_duration` before any payment, without calling the upstream. Otherwise the upstream checks the source. Buyers using the `antseed-videos` skill check the source against the provider's published limits before they pay.
- A job the upstream rejects (for example Recast on a video without a person) is reported as `FAILED`, and its payment channel is closed at once at what the buyer signed so far. For a video above $1.00 that is the opening fee. fal bills nothing for a failed job, and Venice refunds it.
- On fal, it removes `duration` for endpoints that take none. On Venice, it turns Venice's HTML `413` for a body above 32.5 MB into a JSON `413 request_too_large`.

Price edits per second of output with `video_seconds`. Buyers send the source length as `duration`, so that is what they pay for. Fold the upstream's input costs into the rate: fal bills Kling v4 edit on input plus output seconds, and Venice bills Recast on the source length.

```bash
# fal: MiniMax H3 Max Recast at fal's list price ($0.30/s 768P, $0.45/s 1080P) plus a margin
antseed config seller add-service fal minimax/h3-max/recast \
  --unit-billing-models '{"fal-video":{"version":1,"components":[
    {"unit":"video_seconds","priceUsd":0.33,"match":{"resolution":"768P"}},
    {"unit":"video_seconds","priceUsd":0.5,"match":{"resolution":"1080P"}}]}}'

# Venice: the same model; Venice quoted about $0.357/s of source at 768P and $0.536/s at 1080P
antseed config seller add-service video minimax-h3-max-recast \
  --unit-billing-models '{"venice-video":{"version":1,"components":[
    {"unit":"video_seconds","priceUsd":0.4,"match":{"resolution":"768P"}},
    {"unit":"video_seconds","priceUsd":0.6,"match":{"resolution":"1080P"}}]}}'
```

Upstream prices change; check fal's model page or Venice's video quote before you set yours. Buyers refuse any single video above $5.00, so at these rates a Recast edit fits up to about 15 s at 768P.

The source travels inside the request: inline up to the 64 MiB request limit (about 47 MB of video; 32.5 MB of request on Venice), or as a public `https` URL the upstream fetches. For a video edit, which the upstream bills for at least the whole source, the seller measures the source, which must be inline, and answers `422 invalid_video_duration` before calling the upstream unless `duration` is its length in whole seconds, rounded down. A large inline source is uploaded to you twice, once before the payment channel opens and once after.

### Talking-avatar models

Some fal models animate a face image to an audio file and make a video exactly as long as the audio, with no `duration` field of their own, for example Kling AI Avatar v2 (`fal-ai/kling-video/ai-avatar/v2/pro` and `/standard`). fal bills them per second of that video. The plugin recognises them from fal's schema: `audio_url` is required, there is no `video_url`, and no field sets the length (`duration`, `num_frames`). For those it:

- announces `first_frame` (the face, `image_url`) and `audio` in `capabilities.video.inputs` and `requiredInputs`, and no `durationsSeconds`;
- measures the buyer's inline audio (MP3 or PCM WAV, read from its bytes) and answers `422 invalid_video_duration` before any payment, unless `duration` is its length in whole seconds, rounded down. Audio sent as a URL or in another format is refused the same way, because the seller cannot measure it;
- removes `duration` and uploads the audio to fal's file storage (kept for one day), because some of these endpoints take `audio_url` only as a URL.

If fal's schema can't be read at startup, a request with `audio_url` and no `video_url` is checked the same way, unless the service's configured `supportedParameters` include `duration` or `num_frames`.

Price them per second with `video_seconds`: the buyer's `duration` is the audio length, and the video is about as long, so the delivery check (at least 90% of `duration`) passes.

```bash
# Kling AI Avatar v2 at fal's list price ($0.115/s Pro, $0.0562/s Standard) plus a margin
antseed config seller add-service fal fal-ai/kling-video/ai-avatar/v2/pro \
  --capabilities '{"video":{"audio":true}}' \
  --unit-billing-models '{"fal-video":{"version":1,"components":[{"unit":"video_seconds","priceUsd":0.13}]}}'
antseed config seller add-service fal fal-ai/kling-video/ai-avatar/v2/standard \
  --capabilities '{"video":{"audio":true}}' \
  --unit-billing-models '{"fal-video":{"version":1,"components":[{"unit":"video_seconds","priceUsd":0.065}]}}'
```

Buyers refuse any single video above $5.00, so at these rates a Pro avatar fits up to about 38 s of audio.

### Video pricing

| Unit | Charge |
|---|---|
| `video_generations` | `priceUsd` per delivered video |
| `video_seconds` | `priceUsd` × the requested `duration` in seconds |

Components can match the request's `resolution`:

```json
{
  "venice-video": {
    "version": 1,
    "components": [
      { "unit": "video_seconds", "priceUsd": 0.05, "match": { "resolution": "720p" } },
      { "unit": "video_seconds", "priceUsd": 0.1, "match": { "resolution": "1080p" } }
    ]
  }
}
```

- Buyers pay only when the finished video is delivered: a complete MP4 at least 90% of the requested duration and within both peers' download size limit (512 MiB by default; set `ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES` on the seller or `buyer.maxVideoDownloadBytes` on the buyer, up to `4 GiB - 1`, with a 64 MiB fallback for older buyers).
- `video_seconds` needs an explicit `duration` in the request. Use `video_generations` if buyers may send `auto`.
- Buyers refuse video requests priced above $5.00.
- Each paid create opens a payment channel, and you pay its gas before your upstream sees the create. To stop a buyer spending that on videos that never get paid for, a buyer with 16 channels that ended unpaid in the last day, and no paid video since, gets `429 one_off_channel_backoff` with `Retry-After` instead of another channel. The wait starts at a minute and grows to an hour. More than 16 creates starting at once get the same answer with a 5-second wait.

### Video capabilities

Describe what the model accepts under `capabilities.video`. Every field is optional, and buyers don't guess from absence.

| Field | Values |
|---|---|
| `durationsSeconds` | Whole seconds, for example `[5, 10]` |
| `resolutions` | For example `["720p", "1080p"]` |
| `aspectRatios` | For example `["16:9", "9:16"]` |
| `inputs` | Accepted media inputs: `first_frame`, `last_frame`, `reference_image`, `video`, `reference_video`, `audio` (an audio file to lip-sync to, sent as `audio_url`). Empty means text only. |
| `requiredInputs` | Inputs every request must include; each must also be in `inputs` |
| `audio` | Whether the output has audio |

For all other service settings, see [Seller configuration](/docs/provide/config).
